use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::{BuildHasherDefault, Hasher};

use planrs_api::ParsedSearchQuery;
use planrs_api::search::{extract_packed_trigrams, pack_trigram, push_packed_trigrams};

#[derive(Default)]
struct FxHasher {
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

type FxMap<K, V> = HashMap<K, V, BuildHasherDefault<FxHasher>>;
type PostingPair<'a> = (Option<&'a [u32]>, Option<&'a [u32]>);

struct HitScratch {
    scores: Vec<u8>,
    touched: Vec<u32>,
}

impl HitScratch {
    fn new(len: usize) -> Self {
        Self {
            scores: vec![0u8; len],
            touched: Vec::new(),
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct IndexedSearchEntry {
    pub(crate) title_text: String,
    pub(crate) offline_available: bool,
    title_trigrams: Vec<u64>,
    body_trigrams: Vec<u64>,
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
    title_postings: FxMap<u64, Vec<u32>>,
    body_postings: FxMap<u64, Vec<u32>>,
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
        let title_trigrams = extract_packed_trigrams(&title_text);
        for &tri in &title_trigrams {
            insert_posting(&mut self.title_postings, tri, slot);
        }
        let mut stored_chunks = BTreeMap::new();
        let mut body_trigrams = Vec::new();
        for (chunk_key, chunk_text) in chunks {
            if chunk_text.is_empty() {
                continue;
            }
            push_packed_trigrams(chunk_text, &mut body_trigrams);
            stored_chunks.insert(chunk_key.clone(), chunk_text.clone());
        }
        body_trigrams.sort_unstable();
        body_trigrams.dedup();
        for &tri in &body_trigrams {
            insert_posting(&mut self.body_postings, tri, slot);
        }
        self.entries[slot as usize] = Some(IndexedSearchEntry {
            title_text,
            offline_available,
            title_trigrams,
            body_trigrams,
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

        let mut old_title: Option<Vec<u64>> = None;
        let mut new_title: Option<Vec<u64>> = None;
        let mut old_body: Option<Vec<u64>> = None;
        let mut new_body: Option<Vec<u64>> = None;

        if let Some(entry) = self.entries[slot as usize].as_mut() {
            entry.offline_available = offline_available;
            if entry.title_text != title_text {
                title_text.clone_into(&mut entry.title_text);
                let next_title = extract_packed_trigrams(title_text);
                let prev_title = std::mem::replace(&mut entry.title_trigrams, next_title.clone());
                old_title = Some(prev_title);
                new_title = Some(next_title);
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
                let mut next_body = Vec::new();
                for chunk_text in entry.chunks.values() {
                    push_packed_trigrams(chunk_text, &mut next_body);
                }
                next_body.sort_unstable();
                next_body.dedup();
                let prev_body = std::mem::replace(&mut entry.body_trigrams, next_body.clone());
                old_body = Some(prev_body);
                new_body = Some(next_body);
            }
        }

        if let (Some(prev), Some(next)) = (old_title, new_title) {
            diff_postings(&mut self.title_postings, &prev, &next, slot);
        }
        if let (Some(prev), Some(next)) = (old_body, new_body) {
            diff_postings(&mut self.body_postings, &prev, &next, slot);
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
            remove_posting(&mut self.title_postings, tri, slot);
        }
        for tri in existing.body_trigrams {
            remove_posting(&mut self.body_postings, tri, slot);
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
        title_text.clone_into(&mut existing.title_text);
        let next = extract_packed_trigrams(title_text);
        let prev = std::mem::replace(&mut existing.title_trigrams, next.clone());
        diff_postings(&mut self.title_postings, &prev, &next, slot);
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
        let trigrams = extract_packed_trigrams(payload);
        let mut lists: Vec<PostingPair<'_>> = Vec::with_capacity(trigrams.len());
        for tri in &trigrams {
            let body = self.body_postings.get(tri).map(Vec::as_slice);
            let title = self.title_postings.get(tri).map(Vec::as_slice);
            if body.is_none() && title.is_none() {
                return HashSet::new();
            }
            lists.push((body, title));
        }
        if lists.is_empty() {
            return HashSet::new();
        }
        lists.sort_unstable_by_key(|(b, t)| b.map_or(0, <[u32]>::len) + t.map_or(0, <[u32]>::len));
        let mut hits = HashSet::new();
        let (first_body, first_title) = lists[0];
        for &slot in first_body
            .into_iter()
            .flatten()
            .chain(first_title.into_iter().flatten())
        {
            if !self.slot_offline_ok(slot, offline_only) {
                continue;
            }
            if lists[1..].iter().all(|(body, title)| {
                body.is_some_and(|list| list.binary_search(&slot).is_ok())
                    || title.is_some_and(|list| list.binary_search(&slot).is_ok())
            }) {
                hits.insert(slot);
            }
        }
        hits
    }

    fn collect_weighted_hits(
        &self,
        postings: &FxMap<u64, Vec<u32>>,
        weighted: &[(u64, u8)],
        min_weight: u8,
        offline_only: bool,
        scratch: &mut HitScratch,
        out: &mut HashSet<u32>,
    ) {
        scratch.touched.clear();
        for &(tri, weight) in weighted {
            if let Some(list) = postings.get(&tri) {
                for &slot in list {
                    let idx = slot as usize;
                    if let Some(cell) = scratch.scores.get_mut(idx) {
                        if *cell == 0 {
                            scratch.touched.push(slot);
                        }
                        *cell = cell.saturating_add(weight);
                    }
                }
            }
        }
        for &slot in &scratch.touched {
            let score = scratch.scores[slot as usize];
            scratch.scores[slot as usize] = 0;
            if score >= min_weight && self.slot_offline_ok(slot, offline_only) {
                out.insert(slot);
            }
        }
    }

    fn token_candidates(
        &self,
        token: &str,
        alts: &[String],
        mode: TokenMatchMode,
        offline_only: bool,
        scratch: &mut HitScratch,
        any_body_hits: &mut HashSet<u32>,
    ) -> HashSet<u32> {
        let chars: Vec<char> = token.chars().collect();
        let char_len = chars.len();
        let all_tris = extract_packed_trigrams(token);
        let mut token_hits: HashSet<u32> = HashSet::new();

        match mode {
            TokenMatchMode::Strict => {
                let weighted: Vec<(u64, u8)> = all_tris
                    .iter()
                    .filter_map(|&tri| {
                        let w = trigram_weight(tri);
                        (w > 0).then_some((tri, w))
                    })
                    .collect();
                let min_weight = if char_len <= 3 { 2 } else { 3 };
                self.collect_weighted_hits(
                    &self.title_postings,
                    &weighted,
                    min_weight,
                    offline_only,
                    scratch,
                    &mut token_hits,
                );
                let mut body_hits = HashSet::new();
                self.collect_weighted_hits(
                    &self.body_postings,
                    &weighted,
                    min_weight,
                    offline_only,
                    scratch,
                    &mut body_hits,
                );
                if char_len == 4 {
                    for swapped in
                        adjacent_transpositions_4([chars[0], chars[1], chars[2], chars[3]])
                    {
                        let swap_weighted = weighted_trigrams_4(swapped);
                        self.collect_weighted_hits(
                            &self.title_postings,
                            &swap_weighted,
                            4,
                            offline_only,
                            scratch,
                            &mut token_hits,
                        );
                        self.collect_weighted_hits(
                            &self.body_postings,
                            &swap_weighted,
                            4,
                            offline_only,
                            scratch,
                            &mut body_hits,
                        );
                    }
                }
                for slot in body_hits {
                    any_body_hits.insert(slot);
                    token_hits.insert(slot);
                }
            }
            TokenMatchMode::Relaxed => {
                let selective: Vec<(u64, u8)> = all_tris
                    .iter()
                    .filter_map(|&tri| {
                        let w = trigram_weight(tri);
                        (w > 0 || char_len < 5).then_some((tri, 1))
                    })
                    .collect();
                self.collect_weighted_hits(
                    &self.title_postings,
                    &selective,
                    1,
                    offline_only,
                    scratch,
                    &mut token_hits,
                );
                let mut body_hits = HashSet::new();
                self.collect_weighted_hits(
                    &self.body_postings,
                    &selective,
                    1,
                    offline_only,
                    scratch,
                    &mut body_hits,
                );
                for slot in body_hits {
                    any_body_hits.insert(slot);
                    token_hits.insert(slot);
                }
            }
        }

        for marker in alts {
            let hits = self.marker_hits(marker, offline_only);
            any_body_hits.extend(hits.iter().copied());
            token_hits.extend(hits);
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
                full: HashSet::new(),
                title_only: HashSet::new(),
            };
        }

        let mut any_short_token = false;
        let mut long_tokens: Vec<(usize, &str)> = Vec::new();
        for (idx, token) in query.tokens.iter().enumerate() {
            if token.chars().count() < 3 {
                any_short_token = true;
            } else {
                long_tokens.push((idx, token.as_str()));
            }
        }

        let mut scratch = HitScratch::new(self.entries.len());
        let mut any_body_hits: HashSet<u32> = HashSet::new();

        let mut strict_sets: Vec<HashSet<u32>> = Vec::with_capacity(long_tokens.len());
        let mut intersection: Option<HashSet<u32>> = None;
        for &(idx, token) in &long_tokens {
            let alts = query
                .token_marker_alts
                .get(idx)
                .map_or(&[][..], Vec::as_slice);
            let hits = self.token_candidates(
                token,
                alts,
                TokenMatchMode::Strict,
                offline_only,
                &mut scratch,
                &mut any_body_hits,
            );
            intersection = Some(match intersection {
                None => hits.clone(),
                Some(mut prev) => {
                    prev.retain(|slot| hits.contains(slot));
                    prev
                }
            });
            strict_sets.push(hits);
        }

        if !long_tokens.is_empty() && intersection.as_ref().is_some_and(HashSet::is_empty) {
            let mut relaxed_intersection: Option<HashSet<u32>> = None;
            for (pos, &(idx, token)) in long_tokens.iter().enumerate() {
                let hits = if !strict_sets[pos].is_empty() && long_tokens.len() > 1 {
                    strict_sets[pos].clone()
                } else {
                    let alts = query
                        .token_marker_alts
                        .get(idx)
                        .map_or(&[][..], Vec::as_slice);
                    self.token_candidates(
                        token,
                        alts,
                        TokenMatchMode::Relaxed,
                        offline_only,
                        &mut scratch,
                        &mut any_body_hits,
                    )
                };
                relaxed_intersection = Some(match relaxed_intersection {
                    None => hits,
                    Some(mut prev) => {
                        prev.retain(|slot| hits.contains(slot));
                        prev
                    }
                });
                if relaxed_intersection.as_ref().is_some_and(HashSet::is_empty) {
                    break;
                }
            }
            if relaxed_intersection.as_ref().is_some_and(HashSet::is_empty) && long_tokens.len() > 1
            {
                let mut all_relaxed: Option<HashSet<u32>> = None;
                for &(idx, token) in &long_tokens {
                    let alts = query
                        .token_marker_alts
                        .get(idx)
                        .map_or(&[][..], Vec::as_slice);
                    let hits = self.token_candidates(
                        token,
                        alts,
                        TokenMatchMode::Relaxed,
                        offline_only,
                        &mut scratch,
                        &mut any_body_hits,
                    );
                    all_relaxed = Some(match all_relaxed {
                        None => hits,
                        Some(mut prev) => {
                            prev.retain(|slot| hits.contains(slot));
                            prev
                        }
                    });
                    if all_relaxed.as_ref().is_some_and(HashSet::is_empty) {
                        break;
                    }
                }
                intersection = all_relaxed;
            } else {
                intersection = relaxed_intersection;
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

#[derive(Clone, Copy)]
enum TokenMatchMode {
    Strict,
    Relaxed,
}

#[inline]
const fn trigram_weight(packed: u64) -> u8 {
    let a = ((packed >> 42) & 0x1f_ffff) as u32;
    let b = ((packed >> 21) & 0x1f_ffff) as u32;
    let c = (packed & 0x1f_ffff) as u32;
    let space = ' ' as u32;
    if a == space && b == space {
        0
    } else if a == space || c == space {
        1
    } else {
        2
    }
}

#[inline]
const fn adjacent_transpositions_4(c: [char; 4]) -> [[char; 4]; 3] {
    [
        [c[1], c[0], c[2], c[3]],
        [c[0], c[2], c[1], c[3]],
        [c[0], c[1], c[3], c[2]],
    ]
}

#[inline]
fn weighted_trigrams_4(c: [char; 4]) -> [(u64, u8); 4] {
    [
        (pack_trigram(' ', c[0], c[1]), 1),
        (pack_trigram(c[0], c[1], c[2]), 2),
        (pack_trigram(c[1], c[2], c[3]), 2),
        (pack_trigram(c[2], c[3], ' '), 1),
    ]
}

fn insert_posting(postings: &mut FxMap<u64, Vec<u32>>, trigram: u64, slot: u32) {
    let list = postings.entry(trigram).or_default();
    if list.last().is_none_or(|&last| last < slot) {
        list.push(slot);
    } else if let Err(pos) = list.binary_search(&slot) {
        list.insert(pos, slot);
    }
}

fn remove_posting(postings: &mut FxMap<u64, Vec<u32>>, trigram: u64, slot: u32) {
    let empty = if let Some(list) = postings.get_mut(&trigram) {
        if let Ok(pos) = list.binary_search(&slot) {
            list.remove(pos);
        }
        list.is_empty()
    } else {
        false
    };
    if empty {
        postings.remove(&trigram);
    }
}

fn diff_postings(postings: &mut FxMap<u64, Vec<u32>>, old: &[u64], new: &[u64], slot: u32) {
    let mut i = 0usize;
    let mut j = 0usize;
    while i < old.len() && j < new.len() {
        match old[i].cmp(&new[j]) {
            std::cmp::Ordering::Less => {
                remove_posting(postings, old[i], slot);
                i += 1;
            }
            std::cmp::Ordering::Greater => {
                insert_posting(postings, new[j], slot);
                j += 1;
            }
            std::cmp::Ordering::Equal => {
                i += 1;
                j += 1;
            }
        }
    }
    while i < old.len() {
        remove_posting(postings, old[i], slot);
        i += 1;
    }
    while j < new.len() {
        insert_posting(postings, new[j], slot);
        j += 1;
    }
}
