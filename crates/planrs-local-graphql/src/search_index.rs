use std::collections::{BTreeMap, HashMap, HashSet};

use planrs_api::ParsedSearchQuery;
use planrs_api::search::extract_trigram_keys;

type Trigram = [char; 3];

#[derive(Clone, Debug)]
struct IndexedChunk {
    text: String,
    trigrams: Vec<Trigram>,
}

#[derive(Clone, Debug)]
pub(crate) struct IndexedSearchEntry {
    pub(crate) title_text: String,
    pub(crate) offline_available: bool,
    title_trigrams: Vec<Trigram>,
    chunks: BTreeMap<String, IndexedChunk>,
}

impl IndexedSearchEntry {
    pub(crate) fn join_body_into(&self, out: &mut String) {
        out.clear();
        for chunk in self.chunks.values() {
            if chunk.text.is_empty() {
                continue;
            }
            if !out.is_empty() {
                out.push(' ');
            }
            out.push_str(&chunk.text);
        }
    }

    pub(crate) fn chunks_iter(&self) -> impl Iterator<Item = (&str, &str)> {
        self.chunks
            .iter()
            .map(|(key, chunk)| (key.as_str(), chunk.text.as_str()))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CandidateKind {
    Full,
    TitleOnly,
}

pub(crate) struct SearchCandidates {
    all_docs: bool,
    full: HashSet<u32>,
    title_only: HashSet<u32>,
}

impl SearchCandidates {
    pub(crate) fn classify(&self, slot: u32) -> Option<CandidateKind> {
        if self.all_docs || self.full.contains(&slot) {
            Some(CandidateKind::Full)
        } else if self.title_only.contains(&slot) {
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
    title_postings: HashMap<Trigram, HashMap<u32, u32>>,
    body_postings: HashMap<Trigram, HashMap<u32, u32>>,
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

    pub(crate) fn retain_docs(&mut self, keep: &HashSet<String>) {
        let evicted: Vec<String> = self
            .id_to_slot
            .keys()
            .filter(|doc_id| !keep.contains(*doc_id))
            .cloned()
            .collect();
        for doc_id in evicted {
            self.remove(&doc_id);
        }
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

    pub(crate) fn replace_doc(
        &mut self,
        doc_id: String,
        title_text: String,
        chunks: &BTreeMap<String, String>,
        offline_available: bool,
    ) {
        self.remove(&doc_id);
        let slot = self.allocate_slot(doc_id);
        let title_trigrams = extract_trigram_keys(&title_text);
        for &tri in &title_trigrams {
            inc_posting(&mut self.title_postings, tri, slot);
        }
        let mut indexed_chunks = BTreeMap::new();
        for (chunk_key, chunk_text) in chunks {
            if chunk_text.is_empty() {
                continue;
            }
            let trigrams = extract_trigram_keys(chunk_text);
            for &tri in &trigrams {
                inc_posting(&mut self.body_postings, tri, slot);
            }
            indexed_chunks.insert(
                chunk_key.clone(),
                IndexedChunk {
                    text: chunk_text.clone(),
                    trigrams,
                },
            );
        }
        self.entries[slot as usize] = Some(IndexedSearchEntry {
            title_text,
            offline_available,
            title_trigrams,
            chunks: indexed_chunks,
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

        let mut old_title_dec: Vec<Trigram> = Vec::new();
        let mut new_title_inc: Vec<Trigram> = Vec::new();
        let mut old_body_dec: Vec<Trigram> = Vec::new();
        let mut new_body_inc: Vec<Trigram> = Vec::new();
        if let Some(entry) = self.entries[slot as usize].as_mut() {
            entry.offline_available = offline_available;
            if entry.title_text != title_text {
                old_title_dec.append(&mut entry.title_trigrams);
                title_text.clone_into(&mut entry.title_text);
                entry.title_trigrams = extract_trigram_keys(title_text);
                new_title_inc.extend(entry.title_trigrams.iter().copied());
            }
            for key in deletes {
                if let Some(removed) = entry.chunks.remove(key) {
                    old_body_dec.extend(removed.trigrams);
                }
            }
            for (key, text) in upserts {
                if text.is_empty() {
                    if let Some(removed) = entry.chunks.remove(key) {
                        old_body_dec.extend(removed.trigrams);
                    }
                    continue;
                }
                if entry
                    .chunks
                    .get(key)
                    .is_some_and(|existing| existing.text == *text)
                {
                    continue;
                }
                if let Some(previous) = entry.chunks.remove(key) {
                    old_body_dec.extend(previous.trigrams);
                }
                let trigrams = extract_trigram_keys(text);
                new_body_inc.extend(trigrams.iter().copied());
                entry.chunks.insert(
                    key.clone(),
                    IndexedChunk {
                        text: text.clone(),
                        trigrams,
                    },
                );
            }
        }
        for tri in old_title_dec {
            dec_posting(&mut self.title_postings, tri, slot);
        }
        for tri in new_title_inc {
            inc_posting(&mut self.title_postings, tri, slot);
        }
        for tri in old_body_dec {
            dec_posting(&mut self.body_postings, tri, slot);
        }
        for tri in new_body_inc {
            inc_posting(&mut self.body_postings, tri, slot);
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
        for tri in existing.title_trigrams {
            dec_posting(&mut self.title_postings, tri, slot);
        }
        for chunk in existing.chunks.into_values() {
            for tri in chunk.trigrams {
                dec_posting(&mut self.body_postings, tri, slot);
            }
        }
        self.free_slots.push(slot);
    }

    pub(crate) fn update_title_if_present(&mut self, doc_id: &str, title_text: &str) {
        let Some(slot) = self.slot_of(doc_id) else {
            return;
        };
        let Some(existing) = self.entries[slot as usize].as_mut() else {
            return;
        };
        if existing.title_text == title_text {
            return;
        }
        let old_trigrams = std::mem::take(&mut existing.title_trigrams);
        title_text.clone_into(&mut existing.title_text);
        existing.title_trigrams = extract_trigram_keys(title_text);
        let new_trigrams = existing.title_trigrams.clone();
        for tri in old_trigrams {
            dec_posting(&mut self.title_postings, tri, slot);
        }
        for tri in new_trigrams {
            inc_posting(&mut self.title_postings, tri, slot);
        }
    }

    pub(crate) fn set_offline_available(&mut self, available: &HashSet<String>) {
        for (doc_id, &slot) in &self.id_to_slot {
            if let Some(entry) = self.entries[slot as usize].as_mut() {
                entry.offline_available = available.contains(doc_id);
            }
        }
    }

    fn slot_offline_ok(&self, slot: u32, offline_only: bool) -> bool {
        !offline_only
            || self
                .entry(slot)
                .is_some_and(|entry| entry.offline_available)
    }

    fn marker_hits(&self, marker: &str, offline_only: bool) -> HashSet<u32> {
        let payload = marker
            .split(|ch: char| !ch.is_alphanumeric())
            .filter(|part| !part.is_empty())
            .max_by_key(|part| part.len())
            .unwrap_or(marker);
        let trigrams = extract_trigram_keys(payload);
        let mut intersection: Option<HashSet<u32>> = None;
        for tri in &trigrams {
            let body_posting = self.body_postings.get(tri);
            let title_posting = self.title_postings.get(tri);
            if body_posting.is_none() && title_posting.is_none() {
                return HashSet::new();
            }
            intersection = Some(match intersection {
                None => {
                    let mut slots = HashSet::new();
                    if let Some(posting) = body_posting {
                        for &slot in posting.keys() {
                            if self.slot_offline_ok(slot, offline_only) {
                                slots.insert(slot);
                            }
                        }
                    }
                    if let Some(posting) = title_posting {
                        for &slot in posting.keys() {
                            if self.slot_offline_ok(slot, offline_only) {
                                slots.insert(slot);
                            }
                        }
                    }
                    slots
                }
                Some(mut prev) => {
                    prev.retain(|slot| {
                        body_posting.is_some_and(|posting| posting.contains_key(slot))
                            || title_posting.is_some_and(|posting| posting.contains_key(slot))
                    });
                    prev
                }
            });
            if intersection.as_ref().is_some_and(HashSet::is_empty) {
                return HashSet::new();
            }
        }
        intersection.unwrap_or_default()
    }

    pub(crate) fn candidates(
        &self,
        query: &ParsedSearchQuery,
        offline_only: bool,
    ) -> SearchCandidates {
        if query.is_empty_search() || query.has_unresolvable_tag() {
            return SearchCandidates {
                all_docs: false,
                full: HashSet::new(),
                title_only: HashSet::new(),
            };
        }

        let mut any_short_token = false;
        let mut intersection: Option<HashSet<u32>> = None;
        let mut any_body_hits: HashSet<u32> = HashSet::new();

        for (idx, token) in query.tokens.iter().enumerate() {
            if token.chars().count() < 3 {
                any_short_token = true;
                continue;
            }
            let alts = query
                .token_marker_alts
                .get(idx)
                .map_or(&[][..], Vec::as_slice);
            let all_tris = extract_trigram_keys(token);
            let selective: Vec<Trigram> = if token.chars().count() >= 5 {
                all_tris
                    .iter()
                    .copied()
                    .filter(|tri| !(tri[0] == ' ' && tri[1] == ' '))
                    .collect()
            } else {
                Vec::new()
            };
            let body_tris: &[Trigram] = if selective.is_empty() {
                &all_tris
            } else {
                &selective
            };
            let mut token_hits: HashSet<u32> = HashSet::new();
            for tri in &all_tris {
                if let Some(posting) = self.title_postings.get(tri) {
                    for &slot in posting.keys() {
                        if self.slot_offline_ok(slot, offline_only) {
                            token_hits.insert(slot);
                        }
                    }
                }
            }
            for tri in body_tris {
                if let Some(posting) = self.body_postings.get(tri) {
                    for &slot in posting.keys() {
                        if self.slot_offline_ok(slot, offline_only) {
                            token_hits.insert(slot);
                            any_body_hits.insert(slot);
                        }
                    }
                }
            }
            for marker in alts {
                let hits = self.marker_hits(marker, offline_only);
                any_body_hits.extend(hits.iter().copied());
                token_hits.extend(hits);
            }
            intersection = Some(match intersection {
                None => token_hits,
                Some(mut prev) => {
                    prev.retain(|slot| token_hits.contains(slot));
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
                    let hits = self.marker_hits(marker, offline_only);
                    any_body_hits.extend(hits.iter().copied());
                    group_hits.extend(hits);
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

        if query.tokens.len() == 1
            && query.marker_groups.is_empty()
            && query.tags.is_empty()
            && query.tokens[0].chars().count() >= 3
        {
            for (idx, entry) in self.entries.iter().enumerate() {
                if let Some(entry) = entry
                    && (!offline_only || entry.offline_available)
                {
                    let slot = u32::try_from(idx).unwrap_or(u32::MAX);
                    if !full.contains(&slot) {
                        title_only.insert(slot);
                    }
                }
            }
        }

        SearchCandidates {
            all_docs: false,
            full,
            title_only,
        }
    }
}

fn inc_posting(postings: &mut HashMap<Trigram, HashMap<u32, u32>>, trigram: Trigram, slot: u32) {
    let entry = postings
        .entry(trigram)
        .or_default()
        .entry(slot)
        .or_insert(0);
    *entry = entry.saturating_add(1);
}

fn dec_posting(postings: &mut HashMap<Trigram, HashMap<u32, u32>>, trigram: Trigram, slot: u32) {
    let remove_trigram = if let Some(docs) = postings.get_mut(&trigram) {
        if let Some(count) = docs.get_mut(&slot) {
            if *count <= 1 {
                docs.remove(&slot);
            } else {
                *count -= 1;
            }
        }
        docs.is_empty()
    } else {
        false
    };
    if remove_trigram {
        postings.remove(&trigram);
    }
}
