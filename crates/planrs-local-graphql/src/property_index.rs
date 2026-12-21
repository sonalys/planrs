use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};
use std::ops::Bound;

use planrs_api::{
    CollectionFilterGroup, CollectionFilterOperator, CollectionFilterRule, CollectionMatchMode,
    DocumentId, INTERNAL_NON_CUSTOM_PROPERTY_KEYS, MAX_FILTER_VALUE_LEN, project_property_value,
};
use serde_json::Value as JsonValue;

use crate::search_index::FxMap;

const MAX_INDEXED_VALUE_BYTES: usize = MAX_FILTER_VALUE_LEN * 2;
const NUMERIC_EQUALS_EPSILON: f64 = 1e-12;

#[derive(Clone, Copy, Debug)]
pub(crate) struct OrdF64(f64);

impl OrdF64 {
    fn new(value: f64) -> Option<Self> {
        if !value.is_finite() {
            return None;
        }
        Some(Self(if value == 0.0 { 0.0 } else { value }))
    }
}

impl PartialEq for OrdF64 {
    fn eq(&self, other: &Self) -> bool {
        self.0.total_cmp(&other.0).is_eq()
    }
}

impl Eq for OrdF64 {}

impl PartialOrd for OrdF64 {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for OrdF64 {
    fn cmp(&self, other: &Self) -> Ordering {
        self.0.total_cmp(&other.0)
    }
}

enum PostingList {
    One(u32),
    Many(Vec<u32>),
}

impl PostingList {
    fn new(slot: u32) -> Self {
        Self::One(slot)
    }

    fn len(&self) -> usize {
        match self {
            Self::One(_) => 1,
            Self::Many(slots) => slots.len(),
        }
    }

    fn as_slice(&self) -> &[u32] {
        match self {
            Self::One(slot) => std::slice::from_ref(slot),
            Self::Many(slots) => slots.as_slice(),
        }
    }

    fn insert(&mut self, slot: u32) {
        match self {
            Self::One(existing) => {
                if *existing == slot {
                    return;
                }
                let first = (*existing).min(slot);
                let second = (*existing).max(slot);
                *self = Self::Many(vec![first, second]);
            }
            Self::Many(slots) => insert_sorted(slots, slot),
        }
    }

    fn remove(&mut self, slot: u32) -> bool {
        match self {
            Self::One(existing) => *existing == slot,
            Self::Many(slots) => {
                remove_sorted(slots, slot);
                slots.is_empty()
            }
        }
    }
}

#[derive(Default)]
struct KeyIndex {
    exists_docs: Vec<u32>,
    non_empty_docs: Vec<u32>,
    eq_postings: FxMap<String, PostingList>,
    eq_overflow: Vec<u32>,
    list_postings: FxMap<String, PostingList>,
    list_overflow: Vec<u32>,
    num_postings: BTreeMap<OrdF64, PostingList>,
    date_postings: BTreeMap<String, PostingList>,
    date_overflow: Vec<u32>,
}

#[derive(Default)]
struct DocTerms {
    exists: Vec<u32>,
    non_empty: Vec<u32>,
    eq: Vec<(u32, String)>,
    eq_overflow: Vec<u32>,
    list: Vec<(u32, String)>,
    list_overflow: Vec<u32>,
    num: Vec<(u32, OrdF64)>,
    date: Vec<(u32, String)>,
    date_overflow: Vec<u32>,
}

impl DocTerms {
    fn sort_and_dedup(&mut self) {
        self.exists.sort_unstable();
        self.exists.dedup();
        self.non_empty.sort_unstable();
        self.non_empty.dedup();
        self.eq.sort_unstable();
        self.eq.dedup();
        self.eq_overflow.sort_unstable();
        self.eq_overflow.dedup();
        self.list.sort_unstable();
        self.list.dedup();
        self.list_overflow.sort_unstable();
        self.list_overflow.dedup();
        self.num.sort_unstable();
        self.num.dedup();
        self.date.sort_unstable();
        self.date.dedup();
        self.date_overflow.sort_unstable();
        self.date_overflow.dedup();
    }
}

#[derive(Clone, Copy)]
pub(crate) struct DocTimestamps {
    pub(crate) created_at_secs: i64,
    pub(crate) created_at_nanos: u32,
    pub(crate) updated_at_secs: i64,
    pub(crate) updated_at_nanos: u32,
}

struct RangeTerms {
    num: Vec<(u32, OrdF64)>,
    date: Vec<(u32, String)>,
}

pub(crate) struct IndexedDocMeta {
    pub(crate) id_key: String,
    pub(crate) parsed_id: DocumentId,
    pub(crate) created_at_secs: i64,
    pub(crate) created_at_nanos: u32,
    pub(crate) updated_at_secs: i64,
    pub(crate) updated_at_nanos: u32,
    num_terms: Vec<(u32, OrdF64)>,
    date_terms: Vec<(u32, String)>,
}

pub(crate) enum FilterPlan {
    All,
    Empty,
    Slots(Vec<u32>),
}

#[derive(Clone, Copy)]
enum CompareOp {
    Gt,
    Gte,
    Lt,
    Lte,
}

impl CompareOp {
    fn cmp_ord(self, ord: Ordering) -> bool {
        match self {
            Self::Gt => ord.is_gt(),
            Self::Gte => ord.is_ge(),
            Self::Lt => ord.is_lt(),
            Self::Lte => ord.is_le(),
        }
    }

    fn bounds<T: Copy>(self, target: T) -> (Bound<T>, Bound<T>) {
        match self {
            Self::Gt => (Bound::Excluded(target), Bound::Unbounded),
            Self::Gte => (Bound::Included(target), Bound::Unbounded),
            Self::Lt => (Bound::Unbounded, Bound::Excluded(target)),
            Self::Lte => (Bound::Unbounded, Bound::Included(target)),
        }
    }
}

enum RuleConstraint<'a> {
    Empty,
    Posting(&'a [u32]),
    Eq {
        key: &'a KeyIndex,
        lower: String,
        trimmed: &'a str,
        num_bounds: Option<(Bound<OrdF64>, Bound<OrdF64>)>,
    },
    Includes {
        key: &'a KeyIndex,
        lower: String,
    },
    Compare {
        key_id: u32,
        key: &'a KeyIndex,
        op: CompareOp,
        num_target: Option<OrdF64>,
        date_target: &'a str,
    },
}

#[derive(Default)]
pub(crate) struct LocalPropertyIndex {
    built: bool,
    id_to_slot: HashMap<String, u32>,
    docs: Vec<Option<IndexedDocMeta>>,
    free_slots: Vec<u32>,
    key_to_id: FxMap<String, u32>,
    keys: Vec<KeyIndex>,
}

impl LocalPropertyIndex {
    pub(crate) const fn is_built(&self) -> bool {
        self.built
    }

    pub(crate) fn mark_built(&mut self) {
        self.built = true;
    }

    pub(crate) fn clear_unbuilt(&mut self) {
        *self = Self::default();
    }

    pub(crate) fn meta(&self, slot: u32) -> Option<&IndexedDocMeta> {
        self.docs.get(slot as usize).and_then(Option::as_ref)
    }

    fn intern_key(&mut self, key_lower: &str) -> u32 {
        if let Some(&id) = self.key_to_id.get(key_lower) {
            return id;
        }
        let id = u32::try_from(self.keys.len()).unwrap_or(u32::MAX);
        self.keys.push(KeyIndex::default());
        self.key_to_id.insert(key_lower.to_owned(), id);
        id
    }

    fn allocate_slot(&mut self, id_key: String) -> u32 {
        if let Some(slot) = self.free_slots.pop() {
            self.id_to_slot.insert(id_key, slot);
            slot
        } else {
            let slot = u32::try_from(self.docs.len()).unwrap_or(u32::MAX);
            self.docs.push(None);
            self.id_to_slot.insert(id_key, slot);
            slot
        }
    }

    fn extract_terms(&mut self, properties: &str, intern_keys: bool) -> DocTerms {
        let mut terms = DocTerms::default();
        let Ok(JsonValue::Object(obj)) = serde_json::from_str::<JsonValue>(properties) else {
            return terms;
        };
        for (raw_key, raw_val) in &obj {
            if INTERNAL_NON_CUSTOM_PROPERTY_KEYS.contains(&raw_key.as_str()) {
                continue;
            }
            let key_lower = raw_key.to_lowercase();
            if matches!(
                key_lower.as_str(),
                "title" | "folder" | "created_at" | "updated_at"
            ) {
                continue;
            }
            let key_id = if intern_keys {
                self.intern_key(&key_lower)
            } else if let Some(&id) = self.key_to_id.get(&key_lower) {
                id
            } else {
                continue;
            };
            terms.exists.push(key_id);
            let proj = project_property_value(raw_val);
            if !proj.is_empty {
                terms.non_empty.push(key_id);
            }
            if let Some(b) = proj.bool_val {
                terms
                    .eq
                    .push((key_id, if b { "true" } else { "false" }.to_owned()));
            } else if let Some(n) = proj.num_val.and_then(OrdF64::new) {
                terms.num.push((key_id, n));
            } else if let Some(d) = proj.date_val.filter(|s| !s.is_empty()) {
                if d.len() <= MAX_INDEXED_VALUE_BYTES {
                    terms.date.push((key_id, d));
                } else {
                    terms.date_overflow.push(key_id);
                }
            } else if let Some(r) = proj.ref_val.filter(|s| !s.is_empty()) {
                let lower = r.to_lowercase();
                if lower.len() <= MAX_INDEXED_VALUE_BYTES {
                    terms.eq.push((key_id, lower));
                } else {
                    terms.eq_overflow.push(key_id);
                }
            } else if let Some(t) = proj.text_val {
                let lower = t.trim().to_lowercase();
                if !lower.is_empty() {
                    if lower.len() <= MAX_INDEXED_VALUE_BYTES {
                        terms.eq.push((key_id, lower));
                    } else {
                        terms.eq_overflow.push(key_id);
                    }
                }
            }
            if let Some(items) = proj.list_vals {
                for item in items {
                    if item.is_empty() {
                        continue;
                    }
                    if item.len() <= MAX_INDEXED_VALUE_BYTES {
                        terms.list.push((key_id, item));
                    } else {
                        terms.list_overflow.push(key_id);
                    }
                }
            }
        }
        terms.sort_and_dedup();
        terms
    }

    fn attach_terms(&mut self, slot: u32, terms: DocTerms) -> RangeTerms {
        for key_id in terms.exists {
            if let Some(key) = self.keys.get_mut(key_id as usize) {
                insert_sorted(&mut key.exists_docs, slot);
            }
        }
        for key_id in terms.non_empty {
            if let Some(key) = self.keys.get_mut(key_id as usize) {
                insert_sorted(&mut key.non_empty_docs, slot);
            }
        }
        for (key_id, val) in terms.eq {
            if let Some(key) = self.keys.get_mut(key_id as usize) {
                insert_fx_posting_owned(&mut key.eq_postings, val, slot);
            }
        }
        for key_id in terms.eq_overflow {
            if let Some(key) = self.keys.get_mut(key_id as usize) {
                insert_sorted(&mut key.eq_overflow, slot);
            }
        }
        for (key_id, val) in terms.list {
            if let Some(key) = self.keys.get_mut(key_id as usize) {
                insert_fx_posting_owned(&mut key.list_postings, val, slot);
            }
        }
        for key_id in terms.list_overflow {
            if let Some(key) = self.keys.get_mut(key_id as usize) {
                insert_sorted(&mut key.list_overflow, slot);
            }
        }
        for &(key_id, val) in &terms.num {
            if let Some(key) = self.keys.get_mut(key_id as usize) {
                insert_btree_posting(&mut key.num_postings, val, slot);
            }
        }
        for (key_id, val) in &terms.date {
            if let Some(key) = self.keys.get_mut(*key_id as usize) {
                insert_btree_str_posting(&mut key.date_postings, val, slot);
            }
        }
        for key_id in terms.date_overflow {
            if let Some(key) = self.keys.get_mut(key_id as usize) {
                insert_sorted(&mut key.date_overflow, slot);
            }
        }
        RangeTerms {
            num: terms.num,
            date: terms.date,
        }
    }

    fn detach_terms(&mut self, slot: u32, terms: &DocTerms) {
        for &key_id in &terms.exists {
            if let Some(key) = self.keys.get_mut(key_id as usize) {
                remove_sorted(&mut key.exists_docs, slot);
            }
        }
        for &key_id in &terms.non_empty {
            if let Some(key) = self.keys.get_mut(key_id as usize) {
                remove_sorted(&mut key.non_empty_docs, slot);
            }
        }
        for (key_id, val) in &terms.eq {
            if let Some(key) = self.keys.get_mut(*key_id as usize) {
                remove_fx_posting(&mut key.eq_postings, val, slot);
            }
        }
        for &key_id in &terms.eq_overflow {
            if let Some(key) = self.keys.get_mut(key_id as usize) {
                remove_sorted(&mut key.eq_overflow, slot);
            }
        }
        for (key_id, val) in &terms.list {
            if let Some(key) = self.keys.get_mut(*key_id as usize) {
                remove_fx_posting(&mut key.list_postings, val, slot);
            }
        }
        for &key_id in &terms.list_overflow {
            if let Some(key) = self.keys.get_mut(key_id as usize) {
                remove_sorted(&mut key.list_overflow, slot);
            }
        }
        for &(key_id, val) in &terms.num {
            if let Some(key) = self.keys.get_mut(key_id as usize) {
                remove_btree_posting(&mut key.num_postings, &val, slot);
            }
        }
        for (key_id, val) in &terms.date {
            if let Some(key) = self.keys.get_mut(*key_id as usize) {
                remove_btree_posting(&mut key.date_postings, val, slot);
            }
        }
        for &key_id in &terms.date_overflow {
            if let Some(key) = self.keys.get_mut(key_id as usize) {
                remove_sorted(&mut key.date_overflow, slot);
            }
        }
    }

    fn diff_and_apply(&mut self, slot: u32, prev: &DocTerms, next: &DocTerms) {
        diff_sorted(
            &mut self.keys,
            &prev.exists,
            &next.exists,
            |keys, &key_id, is_add| {
                if let Some(key) = keys.get_mut(key_id as usize) {
                    update_sorted(&mut key.exists_docs, slot, is_add);
                }
            },
        );
        diff_sorted(
            &mut self.keys,
            &prev.non_empty,
            &next.non_empty,
            |keys, &key_id, is_add| {
                if let Some(key) = keys.get_mut(key_id as usize) {
                    update_sorted(&mut key.non_empty_docs, slot, is_add);
                }
            },
        );
        diff_sorted(
            &mut self.keys,
            &prev.eq,
            &next.eq,
            |keys, (key_id, val), is_add| {
                if let Some(key) = keys.get_mut(*key_id as usize) {
                    if is_add {
                        insert_fx_posting(&mut key.eq_postings, val, slot);
                    } else {
                        remove_fx_posting(&mut key.eq_postings, val, slot);
                    }
                }
            },
        );
        diff_sorted(
            &mut self.keys,
            &prev.eq_overflow,
            &next.eq_overflow,
            |keys, &key_id, is_add| {
                if let Some(key) = keys.get_mut(key_id as usize) {
                    update_sorted(&mut key.eq_overflow, slot, is_add);
                }
            },
        );
        diff_sorted(
            &mut self.keys,
            &prev.list,
            &next.list,
            |keys, (key_id, val), is_add| {
                if let Some(key) = keys.get_mut(*key_id as usize) {
                    if is_add {
                        insert_fx_posting(&mut key.list_postings, val, slot);
                    } else {
                        remove_fx_posting(&mut key.list_postings, val, slot);
                    }
                }
            },
        );
        diff_sorted(
            &mut self.keys,
            &prev.list_overflow,
            &next.list_overflow,
            |keys, &key_id, is_add| {
                if let Some(key) = keys.get_mut(key_id as usize) {
                    update_sorted(&mut key.list_overflow, slot, is_add);
                }
            },
        );
        diff_sorted(
            &mut self.keys,
            &prev.num,
            &next.num,
            |keys, &(key_id, val), is_add| {
                if let Some(key) = keys.get_mut(key_id as usize) {
                    if is_add {
                        insert_btree_posting(&mut key.num_postings, val, slot);
                    } else {
                        remove_btree_posting(&mut key.num_postings, &val, slot);
                    }
                }
            },
        );
        diff_sorted(
            &mut self.keys,
            &prev.date,
            &next.date,
            |keys, (key_id, val), is_add| {
                if let Some(key) = keys.get_mut(*key_id as usize) {
                    if is_add {
                        insert_btree_str_posting(&mut key.date_postings, val, slot);
                    } else {
                        remove_btree_posting(&mut key.date_postings, val, slot);
                    }
                }
            },
        );
        diff_sorted(
            &mut self.keys,
            &prev.date_overflow,
            &next.date_overflow,
            |keys, &key_id, is_add| {
                if let Some(key) = keys.get_mut(key_id as usize) {
                    update_sorted(&mut key.date_overflow, slot, is_add);
                }
            },
        );
    }

    pub(crate) fn insert_new_doc(
        &mut self,
        id_key: String,
        parsed_id: DocumentId,
        ts: DocTimestamps,
        properties: &str,
    ) {
        let slot = self.allocate_slot(id_key.clone());
        let terms = self.extract_terms(properties, true);
        let range_terms = self.attach_terms(slot, terms);
        self.docs[slot as usize] = Some(IndexedDocMeta {
            id_key,
            parsed_id,
            created_at_secs: ts.created_at_secs,
            created_at_nanos: ts.created_at_nanos,
            updated_at_secs: ts.updated_at_secs,
            updated_at_nanos: ts.updated_at_nanos,
            num_terms: range_terms.num,
            date_terms: range_terms.date,
        });
    }

    pub(crate) fn upsert_doc(
        &mut self,
        id_key: &str,
        parsed_id: DocumentId,
        ts: DocTimestamps,
        old_properties: Option<&str>,
        new_properties: &str,
    ) {
        let Some(&slot) = self.id_to_slot.get(id_key) else {
            self.insert_new_doc(id_key.to_owned(), parsed_id, ts, new_properties);
            return;
        };

        if old_properties == Some(new_properties) {
            if let Some(meta) = self.docs[slot as usize].as_mut() {
                meta.parsed_id = parsed_id;
                meta.created_at_secs = ts.created_at_secs;
                meta.created_at_nanos = ts.created_at_nanos;
                meta.updated_at_secs = ts.updated_at_secs;
                meta.updated_at_nanos = ts.updated_at_nanos;
            }
            return;
        }

        let prev_terms = old_properties.map_or_default(|props| self.extract_terms(props, false));
        let next_terms = self.extract_terms(new_properties, true);
        self.diff_and_apply(slot, &prev_terms, &next_terms);
        if let Some(meta) = self.docs[slot as usize].as_mut() {
            meta.parsed_id = parsed_id;
            meta.created_at_secs = ts.created_at_secs;
            meta.created_at_nanos = ts.created_at_nanos;
            meta.updated_at_secs = ts.updated_at_secs;
            meta.updated_at_nanos = ts.updated_at_nanos;
            meta.num_terms = next_terms.num;
            meta.date_terms = next_terms.date;
        }
    }

    pub(crate) fn remove_doc(&mut self, id_key: &str, old_properties: Option<&str>) {
        let Some(slot) = self.id_to_slot.remove(id_key) else {
            return;
        };
        if let Some(props) = old_properties {
            let terms = self.extract_terms(props, false);
            self.detach_terms(slot, &terms);
        }
        if let Some(cell) = self.docs.get_mut(slot as usize) {
            *cell = None;
        }
        self.free_slots.push(slot);
    }

    fn rule_constraint<'a>(&'a self, rule: &'a CollectionFilterRule) -> Option<RuleConstraint<'a>> {
        let key_lower = rule.property.trim().to_lowercase();
        if matches!(
            key_lower.as_str(),
            "title" | "folder" | "created_at" | "updated_at"
        ) {
            return None;
        }
        match rule.operator {
            CollectionFilterOperator::Exists => {
                let key = self
                    .key_to_id
                    .get(&key_lower)
                    .and_then(|&id| self.keys.get(id as usize));
                Some(key.map_or(RuleConstraint::Empty, |k| {
                    if k.exists_docs.is_empty() {
                        RuleConstraint::Empty
                    } else {
                        RuleConstraint::Posting(&k.exists_docs)
                    }
                }))
            }
            CollectionFilterOperator::IsNotEmpty => {
                let key = self
                    .key_to_id
                    .get(&key_lower)
                    .and_then(|&id| self.keys.get(id as usize));
                Some(key.map_or(RuleConstraint::Empty, |k| {
                    if k.non_empty_docs.is_empty() {
                        RuleConstraint::Empty
                    } else {
                        RuleConstraint::Posting(&k.non_empty_docs)
                    }
                }))
            }
            CollectionFilterOperator::Equals => {
                let trimmed = rule.value.as_deref().unwrap_or("").trim();
                if trimmed.is_empty() {
                    return Some(RuleConstraint::Empty);
                }
                let Some(&key_id) = self.key_to_id.get(&key_lower) else {
                    return Some(RuleConstraint::Empty);
                };
                let key = self.keys.get(key_id as usize)?;
                let lower = trimmed.to_lowercase();
                let num_bounds = trimmed
                    .parse::<f64>()
                    .ok()
                    .filter(|n| n.is_finite())
                    .map(num_eq_bounds);
                if key.date_postings.is_empty()
                    && key.eq_overflow.is_empty()
                    && (num_bounds.is_none() || key.num_postings.is_empty())
                {
                    return Some(
                        key.eq_postings
                            .get(&lower)
                            .map_or(RuleConstraint::Empty, |list| {
                                RuleConstraint::Posting(list.as_slice())
                            }),
                    );
                }
                Some(RuleConstraint::Eq {
                    key,
                    lower,
                    trimmed,
                    num_bounds,
                })
            }
            CollectionFilterOperator::Includes => {
                let lower = rule.value.as_deref().unwrap_or("").trim().to_lowercase();
                if lower.is_empty() {
                    return Some(RuleConstraint::Empty);
                }
                let Some(&key_id) = self.key_to_id.get(&key_lower) else {
                    return Some(RuleConstraint::Empty);
                };
                let key = self.keys.get(key_id as usize)?;
                if key.list_overflow.is_empty() {
                    return Some(
                        key.list_postings
                            .get(&lower)
                            .map_or(RuleConstraint::Empty, |list| {
                                RuleConstraint::Posting(list.as_slice())
                            }),
                    );
                }
                Some(RuleConstraint::Includes { key, lower })
            }
            CollectionFilterOperator::Gt
            | CollectionFilterOperator::Gte
            | CollectionFilterOperator::Lt
            | CollectionFilterOperator::Lte => {
                let trimmed = rule.value.as_deref().unwrap_or("").trim();
                if trimmed.is_empty() {
                    return Some(RuleConstraint::Empty);
                }
                let Some(&key_id) = self.key_to_id.get(&key_lower) else {
                    return Some(RuleConstraint::Empty);
                };
                let key = self.keys.get(key_id as usize)?;
                let op = match rule.operator {
                    CollectionFilterOperator::Gt => CompareOp::Gt,
                    CollectionFilterOperator::Gte => CompareOp::Gte,
                    CollectionFilterOperator::Lt => CompareOp::Lt,
                    CollectionFilterOperator::Lte => CompareOp::Lte,
                    _ => return None,
                };
                let num_target = trimmed.parse::<f64>().ok().and_then(OrdF64::new);
                Some(RuleConstraint::Compare {
                    key_id,
                    key,
                    op,
                    num_target,
                    date_target: trimmed,
                })
            }
            CollectionFilterOperator::NotEquals
            | CollectionFilterOperator::Contains
            | CollectionFilterOperator::NotContains
            | CollectionFilterOperator::NotIncludes
            | CollectionFilterOperator::IsEmpty
            | CollectionFilterOperator::NotExists => None,
        }
    }

    fn estimate_len(constraint: &RuleConstraint<'_>, cap: usize) -> usize {
        match constraint {
            RuleConstraint::Empty => 0,
            RuleConstraint::Posting(slice) => slice.len(),
            RuleConstraint::Eq {
                key,
                lower,
                trimmed,
                num_bounds,
            } => {
                let mut total = key
                    .eq_postings
                    .get(lower.as_str())
                    .map_or(0, PostingList::len)
                    .saturating_add(key.eq_overflow.len());
                if total >= cap {
                    return cap;
                }
                total = total
                    .saturating_add(key.date_postings.get(*trimmed).map_or(0, PostingList::len));
                if total >= cap {
                    return cap;
                }
                if let Some(bounds) = num_bounds {
                    for (_, list) in key.num_postings.range(*bounds) {
                        total = total.saturating_add(list.len());
                        if total >= cap {
                            return cap;
                        }
                    }
                }
                total
            }
            RuleConstraint::Includes { key, lower } => key
                .list_postings
                .get(lower.as_str())
                .map_or(0, PostingList::len)
                .saturating_add(key.list_overflow.len()),
            RuleConstraint::Compare {
                key,
                op,
                num_target,
                date_target,
                ..
            } => {
                let mut total = key.date_overflow.len();
                if total >= cap {
                    return cap;
                }
                if let Some(target) = num_target {
                    for (_, list) in key.num_postings.range(op.bounds(*target)) {
                        total = total.saturating_add(list.len());
                        if total >= cap {
                            return cap;
                        }
                    }
                }
                if !key.date_postings.is_empty() {
                    let bounds = op.bounds(*date_target);
                    for (_, list) in key.date_postings.range::<str, _>(bounds) {
                        total = total.saturating_add(list.len());
                        if total >= cap {
                            return cap;
                        }
                    }
                }
                total
            }
        }
    }

    fn materialize(constraint: &RuleConstraint<'_>) -> Vec<u32> {
        match constraint {
            RuleConstraint::Empty => Vec::new(),
            RuleConstraint::Posting(slice) => slice.to_vec(),
            RuleConstraint::Eq {
                key,
                lower,
                trimmed,
                num_bounds,
            } => {
                let mut out = Vec::new();
                if let Some(list) = key.eq_postings.get(lower.as_str()) {
                    out.extend_from_slice(list.as_slice());
                }
                if let Some(list) = key.date_postings.get(*trimmed) {
                    out.extend_from_slice(list.as_slice());
                }
                if let Some(bounds) = num_bounds {
                    for (_, list) in key.num_postings.range(*bounds) {
                        out.extend_from_slice(list.as_slice());
                    }
                }
                out.extend_from_slice(&key.eq_overflow);
                out.sort_unstable();
                out.dedup();
                out
            }
            RuleConstraint::Includes { key, lower } => {
                let mut out = Vec::new();
                if let Some(list) = key.list_postings.get(lower.as_str()) {
                    out.extend_from_slice(list.as_slice());
                }
                out.extend_from_slice(&key.list_overflow);
                out.sort_unstable();
                out.dedup();
                out
            }
            RuleConstraint::Compare {
                key,
                op,
                num_target,
                date_target,
                ..
            } => {
                let mut out = Vec::new();
                if let Some(target) = num_target {
                    for (_, list) in key.num_postings.range(op.bounds(*target)) {
                        out.extend_from_slice(list.as_slice());
                    }
                }
                if !key.date_postings.is_empty() {
                    let bounds = op.bounds(*date_target);
                    for (_, list) in key.date_postings.range::<str, _>(bounds) {
                        out.extend_from_slice(list.as_slice());
                    }
                }
                out.extend_from_slice(&key.date_overflow);
                out.sort_unstable();
                out.dedup();
                out
            }
        }
    }

    fn slot_matches_compare(
        &self,
        slot: u32,
        key_id: u32,
        key: &KeyIndex,
        op: CompareOp,
        num_target: Option<OrdF64>,
        date_target: &str,
    ) -> bool {
        let Some(meta) = self.meta(slot) else {
            return false;
        };
        if let Some(target) = num_target
            && meta
                .num_terms
                .iter()
                .any(|&(k, n)| k == key_id && op.cmp_ord(n.cmp(&target)))
        {
            return true;
        }
        if !key.date_postings.is_empty()
            && meta.date_terms.iter().any(|&(k, ref d)| {
                k == key_id && op.cmp_ord(d.as_bytes().cmp(date_target.as_bytes()))
            })
        {
            return true;
        }
        !key.date_overflow.is_empty() && key.date_overflow.binary_search(&slot).is_ok()
    }

    fn intersect_constraint(&self, current: &mut Vec<u32>, constraint: &RuleConstraint<'_>) {
        if current.is_empty() {
            return;
        }
        match constraint {
            RuleConstraint::Empty => current.clear(),
            RuleConstraint::Posting(slice) => intersect_sorted_in_place(current, slice),
            RuleConstraint::Compare {
                key_id,
                key,
                op,
                num_target,
                date_target,
            } => {
                let est = Self::estimate_len(constraint, current.len());
                if est < current.len() {
                    let rhs = Self::materialize(constraint);
                    intersect_sorted_in_place(current, &rhs);
                } else {
                    current.retain(|&slot| {
                        self.slot_matches_compare(slot, *key_id, key, *op, *num_target, date_target)
                    });
                }
            }
            RuleConstraint::Eq { .. } | RuleConstraint::Includes { .. } => {
                let rhs = Self::materialize(constraint);
                intersect_sorted_in_place(current, &rhs);
            }
        }
    }

    pub(crate) fn candidates(&self, group: &CollectionFilterGroup) -> FilterPlan {
        if group.rules.is_empty() {
            return FilterPlan::Empty;
        }
        let mut and_constraints: Vec<RuleConstraint<'_>> = Vec::new();
        let mut any_union: Option<Vec<u32>> = None;

        match group.match_mode {
            CollectionMatchMode::All => {
                for rule in &group.rules {
                    if let Some(constraint) = self.rule_constraint(rule) {
                        if matches!(constraint, RuleConstraint::Empty) {
                            return FilterPlan::Empty;
                        }
                        and_constraints.push(constraint);
                    }
                }
            }
            CollectionMatchMode::Any => {
                let mut all_accelerated = true;
                let mut union_slots = Vec::new();
                for rule in &group.rules {
                    let Some(constraint) = self.rule_constraint(rule) else {
                        all_accelerated = false;
                        break;
                    };
                    if let RuleConstraint::Posting(slice) = &constraint {
                        union_slots.extend_from_slice(slice);
                    } else if !matches!(constraint, RuleConstraint::Empty) {
                        union_slots.extend(Self::materialize(&constraint));
                    }
                }
                if all_accelerated {
                    union_slots.sort_unstable();
                    union_slots.dedup();
                    if union_slots.is_empty() {
                        return FilterPlan::Empty;
                    }
                    any_union = Some(union_slots);
                }
            }
        }

        for rule in &group.refine {
            if let Some(constraint) = self.rule_constraint(rule) {
                if matches!(constraint, RuleConstraint::Empty) {
                    return FilterPlan::Empty;
                }
                and_constraints.push(constraint);
            }
        }

        if let Some(mut current) = any_union {
            let mut ranked: Vec<(usize, RuleConstraint<'_>)> = and_constraints
                .into_iter()
                .map(|c| (Self::estimate_len(&c, usize::MAX), c))
                .collect();
            ranked.sort_unstable_by_key(|(est, _)| *est);
            for (_, constraint) in &ranked {
                self.intersect_constraint(&mut current, constraint);
                if current.is_empty() {
                    return FilterPlan::Empty;
                }
            }
            return FilterPlan::Slots(current);
        }

        if and_constraints.is_empty() {
            return FilterPlan::All;
        }

        let mut ranked: Vec<(usize, RuleConstraint<'_>)> = and_constraints
            .into_iter()
            .map(|c| (Self::estimate_len(&c, usize::MAX), c))
            .collect();
        ranked.sort_unstable_by_key(|(est, _)| *est);
        if ranked[0].0 == 0 {
            return FilterPlan::Empty;
        }
        let mut current = Self::materialize(&ranked[0].1);
        for (_, constraint) in &ranked[1..] {
            self.intersect_constraint(&mut current, constraint);
            if current.is_empty() {
                return FilterPlan::Empty;
            }
        }
        FilterPlan::Slots(current)
    }
}

fn num_eq_bounds(expected: f64) -> (Bound<OrdF64>, Bound<OrdF64>) {
    let pad = NUMERIC_EQUALS_EPSILON.max(expected.abs() * f64::EPSILON * 2.0);
    let lo = OrdF64::new(expected - pad).map_or(Bound::Unbounded, Bound::Included);
    let hi = OrdF64::new(expected + pad).map_or(Bound::Unbounded, Bound::Included);
    (lo, hi)
}

fn insert_sorted(list: &mut Vec<u32>, value: u32) {
    if list.last().is_none_or(|&last| value > last) {
        list.push(value);
        return;
    }
    if let Err(pos) = list.binary_search(&value) {
        list.insert(pos, value);
    }
}

fn remove_sorted(list: &mut Vec<u32>, value: u32) {
    if let Ok(pos) = list.binary_search(&value) {
        list.remove(pos);
    }
}

fn insert_fx_posting(map: &mut FxMap<String, PostingList>, key: &str, slot: u32) {
    if let Some(list) = map.get_mut(key) {
        list.insert(slot);
    } else {
        map.insert(key.to_owned(), PostingList::new(slot));
    }
}

fn insert_fx_posting_owned(map: &mut FxMap<String, PostingList>, key: String, slot: u32) {
    if let Some(list) = map.get_mut(&key) {
        list.insert(slot);
    } else {
        map.insert(key, PostingList::new(slot));
    }
}

fn remove_fx_posting(map: &mut FxMap<String, PostingList>, key: &str, slot: u32) {
    let should_remove = map.get_mut(key).is_some_and(|list| list.remove(slot));
    if should_remove {
        map.remove(key);
    }
}

fn insert_btree_posting<K: Ord>(map: &mut BTreeMap<K, PostingList>, key: K, slot: u32) {
    if let Some(list) = map.get_mut(&key) {
        list.insert(slot);
    } else {
        map.insert(key, PostingList::new(slot));
    }
}

fn insert_btree_str_posting(map: &mut BTreeMap<String, PostingList>, key: &str, slot: u32) {
    if let Some(list) = map.get_mut(key) {
        list.insert(slot);
    } else {
        map.insert(key.to_owned(), PostingList::new(slot));
    }
}

fn remove_btree_posting<K: Ord>(map: &mut BTreeMap<K, PostingList>, key: &K, slot: u32) {
    let should_remove = map.get_mut(key).is_some_and(|list| list.remove(slot));
    if should_remove {
        map.remove(key);
    }
}

fn update_sorted(list: &mut Vec<u32>, value: u32, is_add: bool) {
    if is_add {
        insert_sorted(list, value);
    } else {
        remove_sorted(list, value);
    }
}

fn diff_sorted<C, T: Ord>(
    ctx: &mut C,
    prev: &[T],
    next: &[T],
    mut on_change: impl FnMut(&mut C, &T, bool),
) {
    let mut i = 0usize;
    let mut j = 0usize;
    while i < prev.len() && j < next.len() {
        match prev[i].cmp(&next[j]) {
            Ordering::Less => {
                on_change(ctx, &prev[i], false);
                i += 1;
            }
            Ordering::Greater => {
                on_change(ctx, &next[j], true);
                j += 1;
            }
            Ordering::Equal => {
                i += 1;
                j += 1;
            }
        }
    }
    while i < prev.len() {
        on_change(ctx, &prev[i], false);
        i += 1;
    }
    while j < next.len() {
        on_change(ctx, &next[j], true);
        j += 1;
    }
}

fn intersect_sorted_in_place(dst: &mut Vec<u32>, rhs: &[u32]) {
    if rhs.is_empty() {
        dst.clear();
        return;
    }
    if rhs.len() > dst.len().saturating_mul(8) {
        dst.retain(|slot| rhs.binary_search(slot).is_ok());
        return;
    }
    let mut read = 0usize;
    let mut write = 0usize;
    let mut r = 0usize;
    while read < dst.len() && r < rhs.len() {
        match dst[read].cmp(&rhs[r]) {
            Ordering::Less => read += 1,
            Ordering::Greater => r += 1,
            Ordering::Equal => {
                dst[write] = dst[read];
                write += 1;
                read += 1;
                r += 1;
            }
        }
    }
    dst.truncate(write);
}
