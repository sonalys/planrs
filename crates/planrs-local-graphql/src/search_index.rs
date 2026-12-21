use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::{BuildHasherDefault, Hasher};

use planrs_api::ParsedSearchQuery;
use planrs_api::search::{
    WordTokenMatcher, collect_normalized_search_words, extract_packed_trigrams,
};

#[derive(Default)]
pub(crate) struct FxHasher {
    hash: u64,
}

impl FxHasher {
    const K: u64 = 0x517c_c1b7_2722_0a95;

    #[inline]
    fn add(&mut self, word: u64) {
        self.hash = (self.hash.rotate_left(5) ^ word).wrapping_mul(Self::K);
    }
}

impl Hasher for FxHasher {
    fn finish(&self) -> u64 {
        self.hash
    }

    fn write(&mut self, mut bytes: &[u8]) {
        while bytes.len() >= 8 {
            let chunk = u64::from_ne_bytes([
                bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
            ]);
            self.add(chunk);
            bytes = &bytes[8..];
        }
        if bytes.len() >= 4 {
            let chunk = u32::from_ne_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
            self.add(u64::from(chunk));
            bytes = &bytes[4..];
        }
        for &byte in bytes {
            self.add(u64::from(byte));
        }
    }

    fn write_u32(&mut self, i: u32) {
        self.add(u64::from(i));
    }

    fn write_u64(&mut self, i: u64) {
        self.add(i);
    }
}

pub(crate) type FxMap<K, V> = HashMap<K, V, BuildHasherDefault<FxHasher>>;

struct VocabEntry {
    word: String,
    trigrams: Vec<u64>,
    title_docs: Vec<u32>,
    body_docs: Vec<u32>,
}

struct QueryScratch {
    word_stamp: Vec<u32>,
    title_stamp: Vec<u32>,
    epoch: u32,
    matcher: WordTokenMatcher,
}

impl QueryScratch {
    fn new(vocab_len: usize, docs_len: usize) -> Self {
        Self {
            word_stamp: vec![0u32; vocab_len],
            title_stamp: vec![0u32; docs_len],
            epoch: 0,
            matcher: WordTokenMatcher::default(),
        }
    }

    fn next_epoch(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
        if self.epoch == 0 {
            self.word_stamp.fill(0);
            self.title_stamp.fill(0);
            self.epoch = 1;
        }
    }

    fn mark_word(&mut self, wid: u32) -> bool {
        let Some(cell) = self.word_stamp.get_mut(wid as usize) else {
            return false;
        };
        if *cell == self.epoch {
            return false;
        }
        *cell = self.epoch;
        true
    }

    fn mark_title(&mut self, slot: u32) -> bool {
        let Some(cell) = self.title_stamp.get_mut(slot as usize) else {
            return false;
        };
        if *cell == self.epoch {
            return false;
        }
        *cell = self.epoch;
        true
    }
}

#[derive(Clone, Debug)]
pub(crate) struct IndexedSearchEntry {
    pub(crate) title_text: String,
    title_lower: String,
    pub(crate) offline_available: bool,
    title_words: Vec<u32>,
    body_words: Vec<u32>,
    markers: Vec<String>,
    chunks: BTreeMap<String, String>,
}

impl IndexedSearchEntry {
    pub(crate) fn join_body_into(&self, out: &mut String) {
        out.clear();
        for text in self.chunks.values() {
            if text.is_empty() {
                continue;
            }
            if !out.is_empty() {
                out.push(' ');
            }
            out.push_str(text);
        }
    }

    pub(crate) fn chunks_iter(&self) -> impl Iterator<Item = (&str, &str)> {
        self.chunks
            .iter()
            .map(|(key, text)| (key.as_str(), text.as_str()))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CandidateKind {
    Full,
    TitleOnly,
}

pub(crate) struct SearchCandidates {
    all_docs: bool,
    all_title_fallback: bool,
    full: HashSet<u32>,
    title_only: HashSet<u32>,
}

impl SearchCandidates {
    pub(crate) fn classify(&self, slot: u32) -> Option<CandidateKind> {
        if self.all_docs || self.full.contains(&slot) {
            Some(CandidateKind::Full)
        } else if self.all_title_fallback || self.title_only.contains(&slot) {
            Some(CandidateKind::TitleOnly)
        } else {
            None
        }
    }
}

#[derive(Default)]
pub(crate) struct LocalSearchIndex {
    id_to_slot: HashMap<String, u32>,
    entries: Vec<Option<IndexedSearchEntry>>,
    free_slots: Vec<u32>,
    word_to_id: FxMap<String, u32>,
    vocab: Vec<Option<VocabEntry>>,
    free_words: Vec<u32>,
    trigram_to_words: FxMap<u64, Vec<u32>>,
    marker_postings: FxMap<String, Vec<u32>>,
    loaded: bool,
}

impl LocalSearchIndex {
    pub(crate) const fn is_loaded(&self) -> bool {
        self.loaded
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.id_to_slot.is_empty()
    }

    pub(crate) fn mark_loaded(&mut self) {
        self.loaded = true;
    }

    pub(crate) fn slot_of(&self, doc_id: &str) -> Option<u32> {
        self.id_to_slot.get(doc_id).copied()
    }

    pub(crate) fn entry(&self, slot: u32) -> Option<&IndexedSearchEntry> {
        self.entries.get(slot as usize).and_then(Option::as_ref)
    }

    pub(crate) fn doc_entries(&self) -> impl Iterator<Item = (&str, &IndexedSearchEntry)> {
        self.id_to_slot
            .iter()
            .filter_map(|(doc_id, &slot)| self.entry(slot).map(|entry| (doc_id.as_str(), entry)))
    }

    pub(crate) fn retain_docs(&mut self, keep: &HashSet<String>) -> Vec<String> {
        let evicted: Vec<String> = self
            .id_to_slot
            .keys()
            .filter(|doc_id| !keep.contains(*doc_id))
            .cloned()
            .collect();
        for doc_id in &evicted {
            self.remove(doc_id);
        }
        evicted
    }

    pub(crate) fn contains(&self, doc_id: &str) -> bool {
        self.id_to_slot.contains_key(doc_id)
    }

    fn allocate_slot(&mut self, doc_id: String) -> u32 {
        if let Some(slot) = self.free_slots.pop() {
            self.id_to_slot.insert(doc_id, slot);
            slot
        } else {
            let slot = u32::try_from(self.entries.len()).unwrap_or(u32::MAX);
            self.entries.push(None);
            self.id_to_slot.insert(doc_id, slot);
            slot
        }
    }

    fn intern_word(&mut self, word: String) -> u32 {
        if let Some(&wid) = self.word_to_id.get(&word) {
            return wid;
        }
        let wid = if let Some(wid) = self.free_words.pop() {
            wid
        } else {
            let wid = u32::try_from(self.vocab.len()).unwrap_or(u32::MAX);
            self.vocab.push(None);
            wid
        };
        let trigrams = extract_packed_trigrams(&word);
        for &tri in &trigrams {
            insert_posting(&mut self.trigram_to_words, tri, wid);
        }
        self.word_to_id.insert(word.clone(), wid);
        self.vocab[wid as usize] = Some(VocabEntry {
            word,
            trigrams,
            title_docs: Vec::new(),
            body_docs: Vec::new(),
        });
        wid
    }

    fn attach_word_doc(&mut self, wid: u32, slot: u32, is_title: bool) {
        if let Some(entry) = self.vocab.get_mut(wid as usize).and_then(Option::as_mut) {
            let docs = if is_title {
                &mut entry.title_docs
            } else {
                &mut entry.body_docs
            };
            insert_sorted(docs, slot);
        }
    }

    fn detach_word_doc(&mut self, wid: u32, slot: u32, is_title: bool) {
        let should_evict =
            if let Some(entry) = self.vocab.get_mut(wid as usize).and_then(Option::as_mut) {
                let docs = if is_title {
                    &mut entry.title_docs
                } else {
                    &mut entry.body_docs
                };
                remove_sorted(docs, slot);
                entry.title_docs.is_empty() && entry.body_docs.is_empty()
            } else {
                false
            };
        if should_evict && let Some(removed) = self.vocab[wid as usize].take() {
            self.word_to_id.remove(&removed.word);
            for tri in removed.trigrams {
                remove_posting(&mut self.trigram_to_words, tri, wid);
            }
            self.free_words.push(wid);
        }
    }

    fn intern_sorted_words(&mut self, raw_words: Vec<String>) -> Vec<u32> {
        let mut raw = raw_words;
        raw.sort_unstable();
        raw.dedup();
        let mut ids = Vec::with_capacity(raw.len());
        for word in raw {
            ids.push(self.intern_word(word));
        }
        ids.sort_unstable();
        ids.dedup();
        ids
    }

    fn diff_word_postings(&mut self, prev: &[u32], next: &[u32], slot: u32, is_title: bool) {
        let mut i = 0usize;
        let mut j = 0usize;
        while i < prev.len() && j < next.len() {
            match prev[i].cmp(&next[j]) {
                std::cmp::Ordering::Less => {
                    self.detach_word_doc(prev[i], slot, is_title);
                    i += 1;
                }
                std::cmp::Ordering::Greater => {
                    self.attach_word_doc(next[j], slot, is_title);
                    j += 1;
                }
                std::cmp::Ordering::Equal => {
                    i += 1;
                    j += 1;
                }
            }
        }
        while i < prev.len() {
            self.detach_word_doc(prev[i], slot, is_title);
            i += 1;
        }
        while j < next.len() {
            self.attach_word_doc(next[j], slot, is_title);
            j += 1;
        }
    }

    fn diff_marker_postings(&mut self, prev: &[String], next: &[String], slot: u32) {
        let mut i = 0usize;
        let mut j = 0usize;
        while i < prev.len() && j < next.len() {
            match prev[i].cmp(&next[j]) {
                std::cmp::Ordering::Less => {
                    remove_marker_posting(&mut self.marker_postings, &prev[i], slot);
                    i += 1;
                }
                std::cmp::Ordering::Greater => {
                    insert_marker_posting(&mut self.marker_postings, &next[j], slot);
                    j += 1;
                }
                std::cmp::Ordering::Equal => {
                    i += 1;
                    j += 1;
                }
            }
        }
        while i < prev.len() {
            remove_marker_posting(&mut self.marker_postings, &prev[i], slot);
            i += 1;
        }
        while j < next.len() {
            insert_marker_posting(&mut self.marker_postings, &next[j], slot);
            j += 1;
        }
    }

    pub(crate) fn replace_doc(
        &mut self,
        doc_id: String,
        title_text: String,
        chunks: &BTreeMap<String, String>,
        offline_available: bool,
    ) {
        self.remove(&doc_id);
        let slot = self.allocate_slot(doc_id);
        let (title_lower, title_raw_words) = extract_title_words(&title_text);
        let title_words = self.intern_sorted_words(title_raw_words);
        for &wid in &title_words {
            self.attach_word_doc(wid, slot, true);
        }
        let mut stored_chunks = BTreeMap::new();
        let mut body_raw_words = Vec::new();
        let mut markers = Vec::new();
        for (chunk_key, chunk_text) in chunks {
            if chunk_text.is_empty() {
                continue;
            }
            collect_normalized_search_words(chunk_text, &mut body_raw_words, &mut markers);
            stored_chunks.insert(chunk_key.clone(), chunk_text.clone());
        }
        let body_words = self.intern_sorted_words(body_raw_words);
        for &wid in &body_words {
            self.attach_word_doc(wid, slot, false);
        }
        markers.sort_unstable();
        markers.dedup();
        for marker in &markers {
            insert_marker_posting(&mut self.marker_postings, marker, slot);
        }
        self.entries[slot as usize] = Some(IndexedSearchEntry {
            title_text,
            title_lower,
            offline_available,
            title_words,
            body_words,
            markers,
            chunks: stored_chunks,
        });
    }

    pub(crate) fn patch_doc(
        &mut self,
        doc_id: &str,
        title_text: &str,
        upserts: &[(String, String)],
        deletes: &[String],
        offline_available: bool,
    ) {
        let Some(slot) = self.slot_of(doc_id) else {
            let mut initial = BTreeMap::new();
            for (k, v) in upserts {
                if !v.is_empty() {
                    initial.insert(k.clone(), v.clone());
                }
            }
            self.replace_doc(
                doc_id.to_owned(),
                title_text.to_owned(),
                &initial,
                offline_available,
            );
            return;
        };

        let mut next_title_raw: Option<(String, Vec<String>)> = None;
        let mut next_body_raw: Option<(Vec<String>, Vec<String>)> = None;

        if let Some(entry) = self.entries[slot as usize].as_mut() {
            entry.offline_available = offline_available;
            if entry.title_text != title_text {
                title_text.clone_into(&mut entry.title_text);
                next_title_raw = Some(extract_title_words(title_text));
            }
            let mut chunks_changed = false;
            for key in deletes {
                if entry.chunks.remove(key).is_some() {
                    chunks_changed = true;
                }
            }
            for (key, text) in upserts {
                if text.is_empty() {
                    if entry.chunks.remove(key).is_some() {
                        chunks_changed = true;
                    }
                    continue;
                }
                if entry
                    .chunks
                    .get(key)
                    .is_some_and(|existing| existing == text)
                {
                    continue;
                }
                entry.chunks.insert(key.clone(), text.clone());
                chunks_changed = true;
            }
            if chunks_changed {
                let mut words = Vec::new();
                let mut markers = Vec::new();
                for chunk_text in entry.chunks.values() {
                    collect_normalized_search_words(chunk_text, &mut words, &mut markers);
                }
                markers.sort_unstable();
                markers.dedup();
                next_body_raw = Some((words, markers));
            }
        }

        if let Some((title_lower, title_raw)) = next_title_raw {
            let next_title = self.intern_sorted_words(title_raw);
            let prev_title = if let Some(entry) = self.entries[slot as usize].as_mut() {
                entry.title_lower = title_lower;
                std::mem::replace(&mut entry.title_words, next_title.clone())
            } else {
                Vec::new()
            };
            self.diff_word_postings(&prev_title, &next_title, slot, true);
        }

        if let Some((body_raw, next_markers)) = next_body_raw {
            let next_body = self.intern_sorted_words(body_raw);
            let (prev_body, prev_markers) =
                if let Some(entry) = self.entries[slot as usize].as_mut() {
                    let prev_body = std::mem::replace(&mut entry.body_words, next_body.clone());
                    let prev_markers = std::mem::replace(&mut entry.markers, next_markers.clone());
                    (prev_body, prev_markers)
                } else {
                    (Vec::new(), Vec::new())
                };
            self.diff_word_postings(&prev_body, &next_body, slot, false);
            self.diff_marker_postings(&prev_markers, &next_markers, slot);
        }
    }

    pub(crate) fn remove(&mut self, doc_id: &str) {
        let Some(slot) = self.id_to_slot.remove(doc_id) else {
            return;
        };
        let Some(existing) = self.entries[slot as usize].take() else {
            self.free_slots.push(slot);
            return;
        };
        for wid in existing.title_words {
            self.detach_word_doc(wid, slot, true);
        }
        for wid in existing.body_words {
            self.detach_word_doc(wid, slot, false);
        }
        for marker in existing.markers {
            remove_marker_posting(&mut self.marker_postings, &marker, slot);
        }
        self.free_slots.push(slot);
    }

    pub(crate) fn update_title_if_present(&mut self, doc_id: &str, title_text: &str) -> bool {
        let Some(slot) = self.slot_of(doc_id) else {
            return false;
        };
        let needs_update = self.entries[slot as usize]
            .as_ref()
            .is_some_and(|existing| existing.title_text != title_text);
        if !needs_update {
            return false;
        }
        let (title_lower, title_raw) = extract_title_words(title_text);
        let next = self.intern_sorted_words(title_raw);
        let prev = if let Some(existing) = self.entries[slot as usize].as_mut() {
            title_text.clone_into(&mut existing.title_text);
            existing.title_lower = title_lower;
            std::mem::replace(&mut existing.title_words, next.clone())
        } else {
            return false;
        };
        self.diff_word_postings(&prev, &next, slot, true);
        true
    }

    pub(crate) fn set_offline_available(&mut self, available: &HashSet<String>) -> Vec<String> {
        let mut changed = Vec::new();
        for (doc_id, &slot) in &self.id_to_slot {
            if let Some(entry) = self.entries[slot as usize].as_mut() {
                let next = available.contains(doc_id);
                if entry.offline_available != next {
                    entry.offline_available = next;
                    changed.push(doc_id.clone());
                }
            }
        }
        changed
    }

    fn slot_offline_ok(&self, slot: u32, offline_only: bool) -> bool {
        !offline_only
            || self
                .entry(slot)
                .is_some_and(|entry| entry.offline_available)
    }

    fn collect_marker_hits(
        &self,
        marker: &str,
        offline_only: bool,
        any_body_hits: &mut HashSet<u32>,
        out: &mut HashSet<u32>,
    ) {
        if let Some(docs) = self.marker_postings.get(marker) {
            for &slot in docs {
                if self.slot_offline_ok(slot, offline_only) {
                    any_body_hits.insert(slot);
                    out.insert(slot);
                }
            }
        }
    }

    fn token_candidates(
        &self,
        token: &str,
        all_tris: &[u64],
        alts: &[String],
        offline_only: bool,
        scratch: &mut QueryScratch,
        any_body_hits: &mut HashSet<u32>,
    ) -> HashSet<u32> {
        let is_alnum = token.chars().all(char::is_alphanumeric);
        scratch.next_epoch();
        let mut token_hits: HashSet<u32> = HashSet::new();

        for &tri in all_tris {
            let Some(word_ids) = self.trigram_to_words.get(&tri) else {
                continue;
            };
            for &wid in word_ids {
                if !scratch.mark_word(wid) {
                    continue;
                }
                let Some(entry) = self.vocab.get(wid as usize).and_then(Option::as_ref) else {
                    continue;
                };
                if !is_alnum || scratch.matcher.matches_word(token, &entry.word) {
                    for &slot in &entry.body_docs {
                        if self.slot_offline_ok(slot, offline_only) {
                            any_body_hits.insert(slot);
                            token_hits.insert(slot);
                        }
                    }
                    for &slot in &entry.title_docs {
                        if self.slot_offline_ok(slot, offline_only) {
                            token_hits.insert(slot);
                        }
                    }
                } else if !entry.title_docs.is_empty() {
                    for &slot in &entry.title_docs {
                        if scratch.mark_title(slot)
                            && self.slot_offline_ok(slot, offline_only)
                            && self.entry(slot).is_some_and(|doc| {
                                scratch
                                    .matcher
                                    .matches_title_subsequence(token, &doc.title_lower)
                            })
                        {
                            token_hits.insert(slot);
                        }
                    }
                }
            }
        }

        for marker in alts {
            self.collect_marker_hits(marker, offline_only, any_body_hits, &mut token_hits);
        }
        token_hits
    }

    pub(crate) fn candidates(
        &self,
        query: &ParsedSearchQuery,
        offline_only: bool,
    ) -> SearchCandidates {
        if query.is_empty_search() || query.has_unresolvable_tag() {
            return SearchCandidates {
                all_docs: false,
                all_title_fallback: false,
                full: HashSet::new(),
                title_only: HashSet::new(),
            };
        }

        let mut any_short_token = false;
        let mut scratch = QueryScratch::new(self.vocab.len(), self.entries.len());
        let mut any_body_hits: HashSet<u32> = HashSet::new();
        let mut intersection: Option<HashSet<u32>> = None;

        for (idx, token) in query.tokens.iter().enumerate() {
            if token.chars().count() < 3 {
                any_short_token = true;
                continue;
            }
            let all_tris = extract_packed_trigrams(token);
            let is_alnum = token.chars().all(char::is_alphanumeric);
            if !is_alnum && all_tris.is_empty() {
                any_short_token = true;
                continue;
            }
            let alts = query
                .token_marker_alts
                .get(idx)
                .map_or(&[][..], Vec::as_slice);
            let hits = self.token_candidates(
                token,
                &all_tris,
                alts,
                offline_only,
                &mut scratch,
                &mut any_body_hits,
            );
            intersection = Some(match intersection {
                None => hits,
                Some(mut prev) => {
                    prev.retain(|slot| hits.contains(slot));
                    prev
                }
            });
            if intersection.as_ref().is_some_and(HashSet::is_empty) {
                break;
            }
        }

        if !intersection.as_ref().is_some_and(HashSet::is_empty) {
            for group in &query.marker_groups {
                let mut group_hits: HashSet<u32> = HashSet::new();
                for marker in group {
                    self.collect_marker_hits(
                        marker,
                        offline_only,
                        &mut any_body_hits,
                        &mut group_hits,
                    );
                }
                intersection = Some(match intersection {
                    None => group_hits,
                    Some(mut prev) => {
                        prev.retain(|slot| group_hits.contains(slot));
                        prev
                    }
                });
                if intersection.as_ref().is_some_and(HashSet::is_empty) {
                    break;
                }
            }
        }

        let Some(matched) = intersection else {
            return SearchCandidates {
                all_docs: true,
                all_title_fallback: false,
                full: HashSet::new(),
                title_only: HashSet::new(),
            };
        };

        let mut full = HashSet::new();
        let mut title_only = HashSet::new();
        for slot in matched {
            if any_short_token || !query.marker_groups.is_empty() || any_body_hits.contains(&slot) {
                full.insert(slot);
            } else {
                title_only.insert(slot);
            }
        }
        let all_title_fallback = query.tokens.len() == 1
            && query.marker_groups.is_empty()
            && query.tags.is_empty()
            && query.tokens[0].chars().count() >= 3;
        SearchCandidates {
            all_docs: false,
            all_title_fallback,
            full,
            title_only,
        }
    }
}

fn extract_title_words(title: &str) -> (String, Vec<String>) {
    let lower = title.trim().to_lowercase();
    let mut words = Vec::new();
    let mut start: Option<usize> = None;
    for (idx, ch) in lower.char_indices() {
        if ch.is_alphanumeric() {
            if start.is_none() {
                start = Some(idx);
            }
        } else if let Some(s) = start.take() {
            words.push(lower[s..idx].to_owned());
        }
    }
    if let Some(s) = start {
        words.push(lower[s..].to_owned());
    }
    (lower, words)
}

fn insert_sorted(list: &mut Vec<u32>, value: u32) {
    if let Err(pos) = list.binary_search(&value) {
        list.insert(pos, value);
    }
}

fn remove_sorted(list: &mut Vec<u32>, value: u32) {
    if let Ok(pos) = list.binary_search(&value) {
        list.remove(pos);
    }
}

fn insert_posting(postings: &mut FxMap<u64, Vec<u32>>, tri: u64, id: u32) {
    let list = postings.entry(tri).or_default();
    insert_sorted(list, id);
}

fn remove_posting(postings: &mut FxMap<u64, Vec<u32>>, tri: u64, id: u32) {
    let remove_key = if let Some(list) = postings.get_mut(&tri) {
        remove_sorted(list, id);
        list.is_empty()
    } else {
        false
    };
    if remove_key {
        postings.remove(&tri);
    }
}

fn insert_marker_posting(postings: &mut FxMap<String, Vec<u32>>, marker: &str, slot: u32) {
    if let Some(list) = postings.get_mut(marker) {
        insert_sorted(list, slot);
    } else {
        postings.insert(marker.to_owned(), vec![slot]);
    }
}

fn remove_marker_posting(postings: &mut FxMap<String, Vec<u32>>, marker: &str, slot: u32) {
    let remove_key = if let Some(list) = postings.get_mut(marker) {
        remove_sorted(list, slot);
        list.is_empty()
    } else {
        false
    };
    if remove_key {
        postings.remove(marker);
    }
}
