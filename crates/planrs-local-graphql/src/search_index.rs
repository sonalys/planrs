use std::collections::{BTreeMap, HashMap, HashSet};

use planrs_api::{ParsedSearchQuery, extract_trigrams};

#[derive(Clone, Debug)]
struct IndexedChunk {
    text: String,
    trigrams: Vec<String>,
}

#[derive(Clone, Debug)]
pub(crate) struct IndexedSearchEntry {
    pub(crate) title_text: String,
    pub(crate) offline_available: bool,
    title_trigrams: Vec<String>,
    chunks: BTreeMap<String, IndexedChunk>,
}

impl IndexedSearchEntry {
    pub(crate) fn joined_body_text(&self) -> String {
        let mut out = String::new();
        for chunk in self.chunks.values() {
            if chunk.text.is_empty() {
                continue;
            }
            if !out.is_empty() {
                out.push(' ');
            }
            out.push_str(&chunk.text);
        }
        out
    }
}

#[derive(Default)]
pub(crate) struct LocalSearchIndex {
    entries: HashMap<String, IndexedSearchEntry>,
    postings: HashMap<String, HashMap<String, u32>>,
    loaded: bool,
}

impl LocalSearchIndex {
    pub(crate) const fn is_loaded(&self) -> bool {
        self.loaded
    }

    pub(crate) fn mark_loaded(&mut self) {
        self.loaded = true;
    }

    pub(crate) fn get(&self, doc_id: &str) -> Option<&IndexedSearchEntry> {
        self.entries.get(doc_id)
    }

    pub(crate) fn contains(&self, doc_id: &str) -> bool {
        self.entries.contains_key(doc_id)
    }

    pub(crate) fn replace_doc(
        &mut self,
        doc_id: String,
        title_text: String,
        chunks: &BTreeMap<String, String>,
        offline_available: bool,
    ) {
        self.remove(&doc_id);
        let title_trigrams = extract_trigrams(&title_text);
        for tri in &title_trigrams {
            self.inc_posting(tri, &doc_id);
        }
        let mut indexed_chunks = BTreeMap::new();
        for (chunk_key, chunk_text) in chunks {
            if chunk_text.is_empty() {
                continue;
            }
            let trigrams = extract_trigrams(chunk_text);
            for tri in &trigrams {
                self.inc_posting(tri, &doc_id);
            }
            indexed_chunks.insert(
                chunk_key.clone(),
                IndexedChunk {
                    text: chunk_text.clone(),
                    trigrams,
                },
            );
        }
        self.entries.insert(
            doc_id,
            IndexedSearchEntry {
                title_text,
                offline_available,
                title_trigrams,
                chunks: indexed_chunks,
            },
        );
    }

    pub(crate) fn patch_doc(
        &mut self,
        doc_id: &str,
        title_text: &str,
        upserts: &[(String, String)],
        deletes: &[String],
        offline_available: bool,
    ) {
        if !self.entries.contains_key(doc_id) {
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
        }

        let mut old_trigrams_to_dec: Vec<String> = Vec::new();
        let mut new_trigrams_to_inc: Vec<String> = Vec::new();
        if let Some(entry) = self.entries.get_mut(doc_id) {
            entry.offline_available = offline_available;
            if entry.title_text != title_text {
                old_trigrams_to_dec.append(&mut entry.title_trigrams);
                title_text.clone_into(&mut entry.title_text);
                entry.title_trigrams = extract_trigrams(title_text);
                new_trigrams_to_inc.extend(entry.title_trigrams.iter().cloned());
            }
            for key in deletes {
                if let Some(removed) = entry.chunks.remove(key) {
                    old_trigrams_to_dec.extend(removed.trigrams);
                }
            }
            for (key, text) in upserts {
                if text.is_empty() {
                    if let Some(removed) = entry.chunks.remove(key) {
                        old_trigrams_to_dec.extend(removed.trigrams);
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
                    old_trigrams_to_dec.extend(previous.trigrams);
                }
                let trigrams = extract_trigrams(text);
                new_trigrams_to_inc.extend(trigrams.iter().cloned());
                entry.chunks.insert(
                    key.clone(),
                    IndexedChunk {
                        text: text.clone(),
                        trigrams,
                    },
                );
            }
        }
        for tri in &old_trigrams_to_dec {
            self.dec_posting(tri, doc_id);
        }
        for tri in &new_trigrams_to_inc {
            self.inc_posting(tri, doc_id);
        }
    }

    pub(crate) fn remove(&mut self, doc_id: &str) {
        let Some(existing) = self.entries.remove(doc_id) else {
            return;
        };
        for tri in &existing.title_trigrams {
            self.dec_posting(tri, doc_id);
        }
        for chunk in existing.chunks.values() {
            for tri in &chunk.trigrams {
                self.dec_posting(tri, doc_id);
            }
        }
    }

    pub(crate) fn update_title_if_present(&mut self, doc_id: &str, title_text: &str) {
        let Some(existing) = self.entries.get_mut(doc_id) else {
            return;
        };
        if existing.title_text == title_text {
            return;
        }
        let old_trigrams = std::mem::take(&mut existing.title_trigrams);
        title_text.clone_into(&mut existing.title_text);
        existing.title_trigrams = extract_trigrams(title_text);
        let new_trigrams = existing.title_trigrams.clone();
        for tri in &old_trigrams {
            self.dec_posting(tri, doc_id);
        }
        for tri in &new_trigrams {
            self.inc_posting(tri, doc_id);
        }
    }

    pub(crate) fn set_offline_available(&mut self, available: &HashSet<String>) {
        for (doc_id, entry) in &mut self.entries {
            entry.offline_available = available.contains(doc_id);
        }
    }

    pub(crate) fn is_offline_available(&self, doc_id: &str) -> bool {
        self.entries
            .get(doc_id)
            .is_some_and(|entry| entry.offline_available)
    }

    fn marker_hits(&self, marker: &str, offline_only: bool) -> HashSet<String> {
        let payload = marker
            .split(|ch: char| !ch.is_alphanumeric())
            .filter(|part| !part.is_empty())
            .max_by_key(|part| part.len())
            .unwrap_or(marker);
        let trigrams = extract_trigrams(payload);
        let mut intersection: Option<HashSet<String>> = None;
        for tri in &trigrams {
            let Some(posting) = self.postings.get(tri) else {
                return HashSet::new();
            };
            intersection = Some(match intersection {
                None => posting
                    .keys()
                    .filter(|doc_id| !offline_only || self.is_offline_available(doc_id))
                    .cloned()
                    .collect(),
                Some(mut prev) => {
                    prev.retain(|doc_id| posting.contains_key(doc_id));
                    prev
                }
            });
            if intersection.as_ref().is_some_and(HashSet::is_empty) {
                return HashSet::new();
            }
        }
        intersection.unwrap_or_default()
    }

    pub(crate) fn candidate_ids(
        &self,
        query: &ParsedSearchQuery,
        offline_only: bool,
    ) -> HashSet<String> {
        if query.is_empty_search() || query.has_unresolvable_tag() {
            return HashSet::new();
        }
        let mut intersection: Option<HashSet<String>> = None;

        for (idx, token) in query.tokens.iter().enumerate() {
            let alts = query
                .token_marker_alts
                .get(idx)
                .map_or(&[][..], Vec::as_slice);
            if token.chars().count() < 3 {
                continue;
            }
            let token_trigrams = extract_trigrams(token);
            let mut token_hits: HashSet<String> = HashSet::new();
            for tri in &token_trigrams {
                if let Some(posting) = self.postings.get(tri) {
                    for doc_id in posting.keys() {
                        if !offline_only || self.is_offline_available(doc_id) {
                            token_hits.insert(doc_id.clone());
                        }
                    }
                }
            }
            for marker in alts {
                token_hits.extend(self.marker_hits(marker, offline_only));
            }
            intersection = Some(match intersection {
                None => token_hits,
                Some(mut prev) => {
                    prev.retain(|doc_id| token_hits.contains(doc_id));
                    prev
                }
            });
            if intersection.as_ref().is_some_and(HashSet::is_empty) {
                return HashSet::new();
            }
        }

        for group in &query.marker_groups {
            let mut group_hits: HashSet<String> = HashSet::new();
            for marker in group {
                group_hits.extend(self.marker_hits(marker, offline_only));
            }
            intersection = Some(match intersection {
                None => group_hits,
                Some(mut prev) => {
                    prev.retain(|doc_id| group_hits.contains(doc_id));
                    prev
                }
            });
            if intersection.as_ref().is_some_and(HashSet::is_empty) {
                return HashSet::new();
            }
        }

        let Some(mut candidates) = intersection else {
            return self
                .entries
                .iter()
                .filter(|(_, entry)| !offline_only || entry.offline_available)
                .map(|(doc_id, _)| doc_id.clone())
                .collect();
        };

        if query.tokens.len() == 1
            && query.marker_groups.is_empty()
            && query.tokens[0].chars().count() >= 3
        {
            for (doc_id, entry) in &self.entries {
                if (!offline_only || entry.offline_available) && !entry.title_text.is_empty() {
                    candidates.insert(doc_id.clone());
                }
            }
        }
        candidates
    }

    fn inc_posting(&mut self, trigram: &str, doc_id: &str) {
        let entry = self
            .postings
            .entry(trigram.to_owned())
            .or_default()
            .entry(doc_id.to_owned())
            .or_insert(0);
        *entry = entry.saturating_add(1);
    }

    fn dec_posting(&mut self, trigram: &str, doc_id: &str) {
        let remove_trigram = if let Some(docs) = self.postings.get_mut(trigram) {
            if let Some(count) = docs.get_mut(doc_id) {
                if *count <= 1 {
                    docs.remove(doc_id);
                } else {
                    *count -= 1;
                }
            }
            docs.is_empty()
        } else {
            false
        };
        if remove_trigram {
            self.postings.remove(trigram);
        }
    }
}
