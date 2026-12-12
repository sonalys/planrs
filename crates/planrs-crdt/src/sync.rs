//! Update recording, delta encoding, state sync, and update decoding/validation.

#[cfg(feature = "server")]
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, atomic::Ordering};

use yrs::{Doc, ReadTxn, StateVector, Transact, Update, updates::decoder::Decode};

#[cfg(feature = "server")]
use crate::LocalChanges;
use crate::labels::root_labels;
#[cfg(feature = "server")]
use crate::update_skim::{MAX_TYPE_DEPTH, SkimError};
use crate::{CrdtDocument, CrdtError, lock, rich_text_bridge, update_skim};

/// How many roots a document may have (NFR-RELIABILITY-029). Every root
/// stays in memory for as long as the document does, whatever became of
/// its content.
pub const MAX_ROOTS: usize = 65_536;

/// The v1 encoding of an update that adds and deletes nothing.
pub(crate) const EMPTY_UPDATE: [u8; 2] = [0, 0];

/// Records the update each committed transaction on a document makes: the
/// items it added and only the deletions it made (NFR-RELIABILITY-015).
/// Encoding the state since a state vector instead would carry every
/// deletion the document holds, since a delete set has no clock.
#[derive(Clone, Default)]
pub(crate) struct UpdateRecorder {
    updates: Arc<Mutex<Vec<Vec<u8>>>>,
}

impl UpdateRecorder {
    const KEY: &'static str = "update_recorder";
    /// The key of the recorder that lives for one server edit; it may run
    /// next to the long-lived one.
    #[cfg(feature = "server")]
    const EDIT_KEY: &'static str = "edit_recorder";

    /// Records every transaction committed on `doc` from now on.
    pub(crate) fn subscribe(&self, doc: &Doc) {
        self.subscribe_as(doc, Self::KEY);
    }

    fn subscribe_as(&self, doc: &Doc, key: &'static str) {
        let updates = self.updates.clone();
        // A transaction that changes nothing raises no update, so opening
        // one only to subscribe records nothing.
        doc.transact_mut()
            .observe_update_v1(key, move |_txn, event| {
                lock(&updates).push(event.update.clone());
            });
    }

    /// Stops the recording `subscribe_as` started under `key`.
    #[cfg(feature = "server")]
    fn unsubscribe(doc: &Doc, key: &'static str) {
        // No transaction is open here (exclusive access is the contract),
        // so the document's observers can always be reached.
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

    /// The recorded updates merged into one, or the empty update when
    /// nothing was recorded. Recording starts over.
    pub(crate) fn take(&self) -> Result<Vec<u8>, CrdtError> {
        let updates = std::mem::take(&mut *lock(&self.updates));
        if updates.is_empty() {
            return Ok(EMPTY_UPDATE.to_vec());
        }
        yrs::merge_updates_v1(&updates).map_err(|error| CrdtError::InvalidUpdate(error.to_string()))
    }
}

impl CrdtDocument {
    /// Starts recording local edits: from now on, the update each committed
    /// transaction makes is kept until [`Self::take_recorded_update`] (NFR-RELIABILITY-015).
    /// A copy that records its own edits is a device's: from now on it also
    /// tells how they change the entries inside a block (DR-0066).
    /// Doing it again changes nothing.
    pub fn enable_update_recording(&mut self) {
        if self.update_recorder.is_none() {
            let recorder = UpdateRecorder::default();
            recorder.subscribe(&self.doc);
            self.update_recorder = Some(recorder);
        }
        if self.entries_view.is_none() {
            self.absorb_local_changes();
            self.entries_view = Some(self.read_entries_view());
            // And its labels' changes from their plain text (DR-0068 (h)).
            self.label_view = Some(root_labels(&self.doc.transact()));
            // A declared page tells its properties' changes by name from
            // here on (DR-0068 (l)).
            if self.page.is_some() {
                self.property_view = self.get_properties().ok();
            }
        }
    }

    /// The updates recorded since recording started or was last taken or
    /// cleared, merged into one: the items those transactions added and only
    /// the deletions they made. The empty update when nothing was recorded.
    pub fn take_recorded_update(&mut self) -> Result<Vec<u8>, CrdtError> {
        self.update_recorder
            .as_ref()
            .map_or_else(|| Ok(EMPTY_UPDATE.to_vec()), UpdateRecorder::take)
    }

    /// Forgets the updates recorded so far, as after applying remote state.
    pub fn clear_recorded_updates(&mut self) {
        if let Some(recorder) = &self.update_recorder {
            recorder.clear();
        }
    }

    /// Runs `edit` on this document and returns its result with what its
    /// transactions changed, as [`Self::apply_update_and_encode_delta`]
    /// returns for a client's update: `None` when they changed nothing, also
    /// when `edit` failed before changing anything. The edit is authored by
    /// this copy's own CRDT client, so every edit made on one copy shares
    /// one client identity (NFR-RELIABILITY-018).
    ///
    /// An `Err` next to `Some` means the edit failed after changing the
    /// document: the caller must not keep this copy.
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
        self.traces_changed.store(false, Ordering::Relaxed);
        let recorder = UpdateRecorder::default();
        recorder.subscribe_as(&self.doc, UpdateRecorder::EDIT_KEY);
        self.edit_recorder = Some(recorder.clone());
        let result = edit(self);
        self.edit_recorder = None;
        UpdateRecorder::unsubscribe(&self.doc, UpdateRecorder::EDIT_KEY);
        // A server edit is no device's change: it runs no automation, and
        // nothing of it is kept for one (DR-0066).
        self.forget_tracked();
        self.local_changes = LocalChanges::default();
        self.structure_changed.store(false, Ordering::Relaxed);
        if recorder.len() == 0 {
            return (result, None);
        }
        match recorder.take() {
            Ok(delta) => (result, Some(delta)),
            // The transactions' own updates always merge; if they did not,
            // the copy holds changes that cannot be stored.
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

    /// The clock the document's items of a client end at, zero when it
    /// holds none. The state vector is read on the first call only.
    #[cfg(feature = "server")]
    pub fn held_clocks(&self) -> impl Fn(u64) -> u32 + '_ {
        let held = std::cell::OnceCell::new();
        move |client| {
            held.get_or_init(|| self.doc.transact().state_vector())
                .get(&yrs::block::ClientID::new(client))
        }
    }

    /// The CRDT client this copy's own edits are made under.
    #[cfg(feature = "server")]
    pub fn client_id(&self) -> u64 {
        self.doc.client_id().get()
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

    /// What the document holds beyond `known`, for a reader that holds the
    /// rest (`FR-COLLAB-023`). `None` when the reader is to get the whole
    /// state instead: `known` names nothing of this document, so the rest
    /// is all of it, or it names clocks this document lacks, so the reader
    /// holds something that was never stored here and a difference would
    /// leave it there unnoticed.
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

    /// The sections changed since this was last asked.
    #[cfg(feature = "server")]
    pub fn take_section_changes(&self) -> Vec<String> {
        std::mem::take(&mut *lock(&self.section_changes))
            .into_iter()
            .collect()
    }

    /// Whether the register of what the document depends on changed since
    /// this was last asked.
    #[cfg(feature = "server")]
    pub fn take_references_changed(&self) -> bool {
        self.references_changed.swap(false, Ordering::Relaxed)
    }

    /// Whether the register of the members the document tags changed since
    /// this was last asked. The server projects the register when it did
    /// (FR-COLLAB-031, DR-0061).
    #[cfg(feature = "server")]
    pub fn take_mentions_changed(&self) -> bool {
        self.mentions_changed.swap(false, Ordering::Relaxed)
    }

    /// Whether the register of the members who commented on the document
    /// changed since this was last asked. The server projects the register
    /// when it did (`FR-COLLAB-088`, `FR-COLLAB-089`, DR-0100).
    #[cfg(feature = "server")]
    pub fn take_commenters_changed(&self) -> bool {
        self.commenters_changed.swap(false, Ordering::Relaxed)
    }

    /// Whether the document's automations changed since this was last
    /// asked. The server projects the scheduled ones when they did
    /// (FR-AUTO-021, DR-0062).
    #[cfg(feature = "server")]
    pub fn take_automations_changed(&self) -> bool {
        self.automations_changed.swap(false, Ordering::Relaxed)
    }

    /// Whether `map:blocks` changed since this was last asked (`DR-0102`,
    /// `FR-AUTO-306`).
    #[cfg(feature = "server")]
    pub fn take_page_blocks_changed(&self) -> bool {
        self.page_blocks_changed.swap(false, Ordering::Relaxed)
    }

    /// Whether anything below the `properties` root changed since this was
    /// last asked, a value nested in a property included, or the names
    /// root (DR-0068 (l)).
    pub fn take_properties_changed(&self) -> bool {
        self.properties_changed.swap(false, Ordering::Relaxed)
    }

    /// Whether `map:automation-traces` changed since this was last asked
    /// (`DR-0096`, `NFR-AUTO-004`).
    pub fn take_traces_changed(&self) -> bool {
        self.traces_changed.swap(false, Ordering::Relaxed)
    }

    /// Refuses, before anything is applied, an update that skips changes
    /// this document does not have (FR-COLLAB-021): its items start past a
    /// client's clock or leave a gap in it, or it deletes items beyond what
    /// the document and the update itself hold. An item whose origin is
    /// another client's missing item only shows once applied.
    #[cfg(feature = "server")]
    pub fn check_update(&self, update: &ClientUpdate) -> Result<(), CrdtError> {
        self.check_type_places(&update.type_anchors)?;
        let known = self.state_vector();
        // A client's clock once the update's items are integrated. Items
        // and garbage-collected ranges count; skipped ranges do not.
        let mut reached: BTreeMap<u64, u32> = BTreeMap::new();
        for (client, ranges) in update.insertions(true).iter() {
            let mut ranges = ranges.iter().cloned().collect::<Vec<_>>();
            ranges.sort_unstable_by_key(|range| range.start);
            let mut clock = known.get(client);
            for range in ranges {
                if range.start > clock {
                    return Err(CrdtError::MissingPredecessors);
                }
                clock = clock.max(range.end);
            }
            reached.insert(client.get(), clock);
        }
        for (client, ranges) in update.delete_set().iter() {
            let clock = reached
                .get(&client.get())
                .copied()
                .unwrap_or_else(|| known.get(client));
            if ranges.iter().any(|range| range.end > clock) {
                return Err(CrdtError::MissingPredecessors);
            }
        }
        Ok(())
    }

    /// Refuses an update that places a shared type next to an item of a
    /// root of plain values, where it would become an entry of that root
    /// (NFR-RELIABILITY-025). Such an item names no root: only the document
    /// tells where the item beside it lies. Shared types lie in rich text
    /// only, so an item that lies in a type lies in rich text.
    #[cfg(feature = "server")]
    fn check_type_places(&self, anchors: &[update_skim::Id]) -> Result<(), CrdtError> {
        if anchors.is_empty() {
            return Ok(());
        }
        let txn = self.doc.transact();
        for &(client, clock) in anchors {
            let beside = yrs::ID::new(yrs::block::ClientID::new(client), clock);
            // No place: the item is missing, which is refused as such, or
            // was collected, and what is placed next to it is dropped.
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

    /// How many roots the document has.
    #[cfg(feature = "server")]
    pub(crate) fn root_count(&self) -> usize {
        self.doc.transact().root_refs().count()
    }

    /// Applies a client's update and returns what it added to this document:
    /// `None` when it added nothing (FR-COLLAB-020), otherwise the update its
    /// transaction made, carrying only its own deletions
    /// (NFR-RELIABILITY-015).
    ///
    /// # Errors
    ///
    /// [`CrdtError::MissingPredecessors`] when the update builds on changes
    /// the document does not have. Caught before applying when it skips
    /// clocks; after applying, leaving this document changed, when an item's
    /// origin is missing. Validation errors also leave it changed.
    #[cfg(feature = "server")]
    #[tracing::instrument(name = "crdt.apply_update_delta", skip_all)]
    pub fn apply_update_and_encode_delta(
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
        self.traces_changed.store(false, Ordering::Relaxed);
        self.check_update(&update)?;
        let before_shape = self.shape_snapshot()?;
        self.structure_changed.store(false, Ordering::Relaxed);
        let roots_before = update.names_root.then(|| self.root_count());
        let ClientUpdate {
            update,
            new_type_depth,
            ..
        } = update;
        // The transaction is dropped by hand: its drop commits, and after a
        // panic inside Yrs that would run on a half-changed document.
        let mut txn = std::mem::ManuallyDrop::new(self.doc.transact_mut());
        let applied = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            txn.apply_update(update)
                .map_err(|error| CrdtError::InvalidUpdate(error.to_string()))?;
            #[cfg(test)]
            assert!(
                !crate::tests::PANIC_WHILE_APPLYING.with(std::cell::Cell::get),
                "a panic inside Yrs, for the test"
            );
            // Committing runs the observers and squashes the transaction's
            // blocks and deletions; it happens once, so dropping the
            // transaction does not commit again. The update it encodes is
            // the one an update observer receives.
            txn.commit();
            // The types the update adds hang below types the document held,
            // which the commit lists with their ancestors
            // (NFR-RELIABILITY-022).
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
            // Yrs panicked on the update (NFR-RELIABILITY-023). Its
            // transaction still holds the document and nothing may touch
            // either again: both are left behind, never dropped, and the
            // caller, who must not keep this document after an error, gets
            // an empty one in its place.
            tracing::error!("Yrs panicked applying an update; the update is refused");
            // The empty document in its place is still the page it was
            // declared (DR-0068 (l)).
            let page = self.page.take();
            std::mem::forget(std::mem::take(self));
            // It records nothing, so it keeps no view of its properties.
            self.page = page;
            return Err(CrdtError::InvalidUpdate(
                "the update cannot be applied".to_string(),
            ));
        };
        drop(std::mem::ManuallyDrop::into_inner(txn));
        // A client's update is no change of this copy's (FR-AUTO-012).
        self.forget_tracked();
        let delta = applied?;
        // An update that depends on changes this document has never seen
        // cannot be integrated or validated. Yrs would park it and carry it
        // in every later encoded state, so refuse it instead of storing it.
        if self.doc.transact().has_missing_updates() {
            return Err(CrdtError::MissingPredecessors);
        }
        // NFR-RELIABILITY-029: only an item placed in a root by name makes
        // a root, so the roots are counted only then.
        if let Some(before) = roots_before {
            let after = self.root_count();
            if after > before && after > MAX_ROOTS {
                return Err(CrdtError::InvalidUpdate(format!(
                    "a document holds at most {MAX_ROOTS} roots"
                )));
            }
        }
        // Rich-text fragments live in their own roots, so a typing update
        // leaves every structural root untouched. Skip the full JSON snapshot
        // and transition validation in that (dominant) case.
        if self.structure_changed.swap(false, Ordering::Relaxed) {
            let after_snapshot = self.checked_snapshot()?;
            after_snapshot.validate()?;
            if let Some(shape) = &before_shape
                && after_snapshot.shape.as_ref() != Some(shape)
            {
                return Err(CrdtError::ShapeConflict(shape.name.clone()));
            }
        }
        Ok(delta)
    }

    #[cfg_attr(
        feature = "server",
        tracing::instrument(name = "crdt.apply_update", skip_all, fields(bytes = update_bytes.len()))
    )]
    pub fn apply_update(&mut self, update_bytes: &[u8]) -> Result<(), CrdtError> {
        // The optimistic path avoids copying the whole document. Keep a
        // binary backup so a rejected structural update still leaves the
        // caller's document intact.
        // What this copy's own writes changed so far stays theirs; what the
        // update changes is no change of this copy's (FR-AUTO-012).
        self.absorb_local_changes();
        let backup = self.encode_state();
        let before_shape = self.shape_snapshot()?;
        let recorded_count = self.update_recorder.as_ref().map(UpdateRecorder::len);
        #[cfg(feature = "server")]
        let edit_recorded_count = self.edit_recorder.as_ref().map(UpdateRecorder::len);
        #[cfg(not(feature = "server"))]
        let edit_recorded_count: Option<usize> = None;
        self.structure_changed.store(false, Ordering::Relaxed);
        let result = (|| {
            self.apply_update_unchecked(update_bytes)?;
            if self.structure_changed.swap(false, Ordering::Relaxed) {
                let after = self.checked_snapshot()?;
                after.validate()?;
                if let Some(shape) = &before_shape
                    && after.shape.as_ref() != Some(shape)
                {
                    return Err(CrdtError::ShapeConflict(shape.name.clone()));
                }
            }
            Ok(())
        })();
        #[cfg(feature = "server")]
        self.take_section_changes();
        if let Err(error) = result {
            // A refused update leaves the document as it was. The backup is
            // its own state, so it needs no validation; rebuilding never
            // fails, and parked data stays parked as before.
            self.rebuild_keeping(&backup, recorded_count, edit_recorded_count, false);
            return Err(error);
        }
        self.forget_tracked();
        Ok(())
    }

    /// Puts the document back to `backup`, its own state before a change
    /// that is not kept, keeping what this copy holds beside its Yrs
    /// document. With `leak`, the document replaced is left behind, never
    /// dropped: a transaction left part written still holds it, and
    /// nothing may touch either again.
    fn rebuild_keeping(
        &mut self,
        backup: &[u8],
        recorded_count: Option<usize>,
        edit_recorded_count: Option<usize>,
        leak: bool,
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
        let property_view = self.property_view.take();
        let label_view = self.label_view.take();
        if leak {
            std::mem::forget(std::mem::take(self));
        }
        *self = Self::rebuild_with_client_id(backup, client_id);
        // The backup is the document the changes and the views were of,
        // and the page it was declared (DR-0068 (l)).
        self.local_changes = local_changes;
        self.entries_view = entries_view;
        self.page = page;
        self.automation_page = automation_page;
        self.automation_actor = automation_actor;
        self.automation_labels = automation_labels;
        self.property_view = property_view;
        self.label_view = label_view;
        if let Some(recorder) = recorder {
            // What was not kept is not a local edit: forget it, and record
            // the rebuilt document's later edits.
            if let Some(recorded_count) = recorded_count {
                recorder.truncate(recorded_count);
            }
            recorder.subscribe(&self.doc);
            self.update_recorder = Some(recorder);
        }
        #[cfg(feature = "server")]
        if let Some(edit_recorder) = edit_recorder {
            // Preserve the active `edit_and_encode_delta` recorder across a
            // discarded guarded write so a subsequent failed trace write still
            // emits its delta (`DR-0096`).
            if let Some(edit_recorded_count) = edit_recorded_count {
                edit_recorder.truncate(edit_recorded_count);
            }
            edit_recorder.subscribe_as(&self.doc, UpdateRecorder::EDIT_KEY);
            self.edit_recorder = Some(edit_recorder);
        }
        #[cfg(not(feature = "server"))]
        let _ = edit_recorded_count;
    }

    /// What a write that may write a label through the bridge keeps to
    /// fall back to: the document's state and how many updates it had
    /// recorded ([`Self::discard_failed_write`]).
    pub(crate) fn write_backup(&self) -> (Vec<u8>, Option<usize>, Option<usize>) {
        #[cfg(feature = "server")]
        let edit_count = self.edit_recorder.as_ref().map(UpdateRecorder::len);
        #[cfg(not(feature = "server"))]
        let edit_count = None;
        (
            self.encode_state(),
            self.update_recorder.as_ref().map(UpdateRecorder::len),
            edit_count,
        )
    }

    /// Discards a guarded write that failed or panicked part way (DR-0068,
    /// settled with package 4a): its transaction was left behind, never
    /// committed, and the document is rebuilt from `backup`, its state
    /// before the write. The caller reports the write refused: nothing of
    /// it is kept.
    pub(crate) fn discard_failed_write(&mut self, backup: (Vec<u8>, Option<usize>, Option<usize>)) {
        #[cfg(feature = "server")]
        tracing::error!("an entry's label could not be written; the write is discarded");
        let (state, recorded_count, edit_recorded_count) = backup;
        self.rebuild_keeping(&state, recorded_count, edit_recorded_count, true);
    }

    /// Runs `write` in one transaction. When `guarded`, because it may
    /// write a label through the bridge, it runs as `apply_update` applies
    /// an update: what this copy's own writes changed so far taken in, the
    /// transaction in `ManuallyDrop` and the write in `catch_unwind`, so
    /// neither an error nor a panic commits it, and either discards the
    /// write ([`Self::discard_failed_write`]). A write that is not guarded
    /// writes no label and runs in a plain transaction, which a panic
    /// commits as it unwinds, as every other write does.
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
        // What this copy's own writes changed before stays theirs, kept
        // through a discard (as `apply_update` keeps it).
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

    /// Merges an update the log already holds, as `restore` replays a tail:
    /// it was validated when it was accepted. Merging one the document
    /// already holds changes nothing, and it runs no automation
    /// (FR-AUTO-055).
    #[cfg(feature = "server")]
    pub fn merge_stored_update(&mut self, update_bytes: &[u8]) -> Result<(), CrdtError> {
        self.absorb_local_changes();
        let merged = self.apply_update_unchecked(update_bytes);
        self.forget_tracked();
        merged
    }

    /// Merges an update that is part of the document whatever this copy
    /// makes of it: one the server stored, or one another device made.
    /// Unlike [`Self::apply_update`] it keeps no copy of the document to
    /// fall back to and validates nothing, so its cost is the update's, not
    /// the document's (on a device's copy, an update that moves blocks also
    /// has the entries inside each block read again, DR-0066). It is no
    /// change of this copy's and runs no automation (FR-AUTO-012). Returns
    /// whether the update changed anything outside rich text (the shape,
    /// sections, properties, or page blocks), which is when a reader of the
    /// snapshot has to read it again.
    pub fn merge_trusted_update(&mut self, update_bytes: &[u8]) -> Result<bool, CrdtError> {
        self.absorb_local_changes();
        let merged = self.merge_unchecked(update_bytes);
        self.forget_tracked();
        merged
    }

    /// Merges an update this device's page editor made and already holds
    /// (DR-0066): a change of its own, its undo and redo included, as
    /// [`Self::merge_trusted_update`] merges one, but kept as this copy's
    /// own change, so the automations it fires run here (FR-AUTO-087).
    pub fn merge_local_update(&mut self, update_bytes: &[u8]) -> Result<bool, CrdtError> {
        self.merge_unchecked(update_bytes)
    }

    /// Merges an update without checking it; whether it changed anything
    /// outside rich text.
    fn merge_unchecked(&mut self, update_bytes: &[u8]) -> Result<bool, CrdtError> {
        self.structure_changed.store(false, Ordering::Relaxed);
        let merged = self.apply_update_unchecked(update_bytes);
        #[cfg(feature = "server")]
        self.take_section_changes();
        let changed = self.structure_changed.swap(false, Ordering::Relaxed);
        merged.map(|()| changed)
    }

    // Yrs documents use interior mutability, so nothing here needs `&mut`.
    // Exclusive access is still the contract: a second transaction on the
    // same document would panic.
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

/// The id of an update (FR-COLLAB-018, DR-0051), computed from its bytes the
/// same way on the server and, through WASM, on the device: the CRDT ids of
/// the items it adds, as `client:from-to` (the client's lowest clock and the
/// end of its highest block, exclusive) for each client in ascending order,
/// joined by commas. These are the ranges `Y.parseUpdateMeta` reports.
///
/// An update that adds no items (it only deletes) has no CRDT id of its own;
/// it is named by its content instead: see [`update_hash_id`].
///
/// # Errors
///
/// [`CrdtError::InvalidUpdate`] when the bytes are not a v1 update.
pub fn update_id(update: &[u8]) -> Result<String, CrdtError> {
    // Read without the Yrs decoder: these may be bytes from a connection
    // nobody is signed in on (NFR-RELIABILITY-022).
    let ranges =
        update_skim::ranges(update).map_err(|error| CrdtError::InvalidUpdate(error.to_string()))?;
    Ok(update_skim::id_of(&ranges).unwrap_or_else(|| update_hash_id(update)))
}

/// A client's update: read and bounded before the Yrs decoder saw it
/// (NFR-RELIABILITY-022), then decoded.
#[cfg(feature = "server")]
pub struct ClientUpdate {
    update: Update,
    /// How deep the shared types it adds nest among themselves.
    new_type_depth: u32,
    /// The CRDT clients it holds items of, ascending, each with the clock
    /// its items end at.
    clients: Vec<(u64, u32)>,
    /// Whether an item of it is placed in a root by name.
    names_root: bool,
    /// The items of the document its new shared types are placed next to.
    pub(crate) type_anchors: Vec<update_skim::Id>,
}

#[cfg(feature = "server")]
impl ClientUpdate {
    /// The CRDT clients the update holds items of, each with the clock its
    /// items end at (`FR-COLLAB-024`). One that only deletes names none.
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

/// Decodes a v1 update a client sent.
///
/// # Errors
///
/// [`CrdtError::InvalidUpdate`] when the bytes are not a v1 update the
/// product could have written, nest values or shared types too deep, or
/// make Yrs panic.
#[cfg(feature = "server")]
pub fn decode_update(update: &[u8]) -> Result<ClientUpdate, CrdtError> {
    let invalid = |reason: &dyn std::fmt::Display| CrdtError::InvalidUpdate(reason.to_string());
    let skim = update_skim::skim(update).map_err(|error| invalid(&error))?;
    let decoded = std::panic::catch_unwind(|| Update::decode_v1(update))
        .map_err(|_| invalid(&"the update cannot be read"))?
        .map_err(|error| invalid(&error))?;
    // The checks above hold only if both readers saw the same update.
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

/// The longest state vector a subscription may name: one entry for each of
/// some thousands of editing sessions.
#[cfg(feature = "server")]
const MAX_STATE_VECTOR_BYTES: usize = 64 * 1024;

/// A state vector a client sent, or `None` when it has none, or the bytes
/// are not one: the caller then answers with the whole state.
#[cfg(feature = "server")]
pub fn decode_state_vector(bytes: &[u8]) -> Option<StateVector> {
    if bytes.is_empty() || bytes.len() > MAX_STATE_VECTOR_BYTES {
        return None;
    }
    std::panic::catch_unwind(|| StateVector::decode_v1(bytes))
        .ok()?
        .ok()
}

/// Decodes a v1 update this side stored or made itself: it was checked
/// when it was accepted.
pub(crate) fn decode_stored(update: &[u8]) -> Result<Update, CrdtError> {
    Update::decode_v1(update).map_err(|error| CrdtError::InvalidUpdate(error.to_string()))
}

/// How deep the deepest of `changed` lies below its root. A commit lists
/// each type it changed followed by its ancestors, up to the root.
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

/// The id of an update named by its content: `h:` and the first 16 lowercase
/// hex digits of the SHA-256 of its bytes. Used for an update that adds no
/// items, and for bytes that are not an update at all.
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
