use std::{
    borrow::Borrow,
    collections::{BTreeSet, HashMap, HashSet},
    hash::{Hash, Hasher},
    sync::Arc,
};

use crate::{
    Object, Subject,
    error::{Error, Result},
    types::RelationshipTuple,
};

/// A parsed relationship tuple.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Tuple {
    pub subject: Subject,
    pub relation: String,
    pub object: Object,
}

impl Tuple {
    pub fn new(subject: Subject, relation: impl Into<String>, object: Object) -> Self {
        Self {
            subject,
            relation: relation.into(),
            object,
        }
    }

    pub fn from_wire(tuple: &RelationshipTuple) -> Result<Self> {
        let (subject, relation, object) = tuple.parsed()?;
        Ok(Self::new(subject, relation, object))
    }
}

/// Read access to the relationship tuples.
///
/// Implementations only need to answer three simple queries. The engine does
/// the graph walking itself, which keeps the authorization semantics identical
/// on every backend.
///
/// All returned collections are owned snapshots; callers never hold a borrow
/// across an await point or a mutable operation.
pub trait TupleStore: Send + Sync {
    /// Direct tuples with this object and relation.
    fn tuples_for_object(&self, object_type: &str, object_id: &str, relation: &str) -> Vec<Tuple>;

    /// Every object id of this type that the store knows about. This is the
    /// candidate universe for list operations; a type with no tuples has no
    /// accessible objects.
    fn object_ids(&self, object_type: &str) -> Vec<String>;

    /// Every subject reference of this type that the store knows about,
    /// including usersets (`group:g#member`) and wildcards (`user:*`).
    fn subject_refs(&self, subject_type: &str) -> Vec<String>;
}

/// Borrowed lookup key for `(object_type, object_id, relation)` maps so reads
/// avoid allocating three `String`s per lookup.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ObjectRelationKey {
    pub(crate) object_type: String,
    pub(crate) object_id: String,
    pub(crate) relation: String,
}

impl ObjectRelationKey {
    pub(crate) fn new(
        object_type: impl Into<String>,
        object_id: impl Into<String>,
        relation: impl Into<String>,
    ) -> Self {
        Self {
            object_type: object_type.into(),
            object_id: object_id.into(),
            relation: relation.into(),
        }
    }
}

pub(crate) trait ObjectRelationRef {
    fn parts(&self) -> (&str, &str, &str);
}

impl ObjectRelationRef for ObjectRelationKey {
    fn parts(&self) -> (&str, &str, &str) {
        (&self.object_type, &self.object_id, &self.relation)
    }
}

impl ObjectRelationRef for (&str, &str, &str) {
    fn parts(&self) -> (&str, &str, &str) {
        *self
    }
}

impl Hash for ObjectRelationKey {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.parts().hash(state);
    }
}

impl<'a> Borrow<dyn ObjectRelationRef + 'a> for ObjectRelationKey {
    fn borrow(&self) -> &(dyn ObjectRelationRef + 'a) {
        self
    }
}

impl PartialEq for dyn ObjectRelationRef + '_ {
    fn eq(&self, other: &Self) -> bool {
        self.parts() == other.parts()
    }
}

impl Eq for dyn ObjectRelationRef + '_ {}

impl Hash for dyn ObjectRelationRef + '_ {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.parts().hash(state);
    }
}

/// An in-memory tuple store.
///
/// This is the backend used by tests and by the WebAssembly client. It can also
/// be filled from a PostgreSQL snapshot with `authz::postgres::load_store`.
#[derive(Clone, Debug, Default)]
pub struct MemoryStore {
    by_object: HashMap<ObjectRelationKey, Vec<Tuple>>,
    objects_by_type: HashMap<String, HashSet<String>>,
    subjects_by_type: HashMap<String, HashSet<String>>,
    seen: HashSet<Tuple>,
}

impl MemoryStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn from_tuples(tuples: impl IntoIterator<Item = Tuple>) -> Self {
        let mut store = Self::new();
        for tuple in tuples {
            store.insert(tuple);
        }
        store
    }

    pub fn from_wire(tuples: impl IntoIterator<Item = RelationshipTuple>) -> Result<Self> {
        let mut store = Self::new();
        for tuple in tuples {
            store.insert(Tuple::from_wire(&tuple)?);
        }
        Ok(store)
    }

    /// Insert a tuple. Duplicate tuples are ignored.
    pub fn insert(&mut self, tuple: Tuple) {
        if !self.seen.insert(tuple.clone()) {
            return;
        }
        self.objects_by_type
            .entry(tuple.object.type_name.clone())
            .or_default()
            .insert(tuple.object.id.clone());
        self.subjects_by_type
            .entry(tuple.subject.type_name().to_string())
            .or_default()
            .insert(tuple.subject.to_string_form());
        self.by_object
            .entry(ObjectRelationKey::new(
                tuple.object.type_name.clone(),
                tuple.object.id.clone(),
                tuple.relation.clone(),
            ))
            .or_default()
            .push(tuple);
    }

    pub fn add(
        &mut self,
        subject: impl AsRef<str>,
        relation: impl Into<String>,
        object: impl AsRef<str>,
    ) -> Result<()> {
        let relation = relation.into();
        if relation.is_empty() {
            return Err(Error::invalid_input("tuple relation must not be empty"));
        }
        self.insert(Tuple::new(
            Subject::parse(subject.as_ref())?,
            relation,
            Object::parse(object.as_ref())?,
        ));
        Ok(())
    }

    pub fn len(&self) -> usize {
        self.seen.len()
    }

    pub fn is_empty(&self) -> bool {
        self.seen.is_empty()
    }

    /// All tuples, in insertion-independent order.
    pub fn tuples(&self) -> Vec<Tuple> {
        let mut tuples: Vec<Tuple> = self.seen.iter().cloned().collect();
        tuples.sort_by(|left, right| {
            left.object
                .to_string_form()
                .cmp(&right.object.to_string_form())
                .then_with(|| left.relation.cmp(&right.relation))
                .then_with(|| {
                    left.subject
                        .to_string_form()
                        .cmp(&right.subject.to_string_form())
                })
        });
        tuples
    }

    /// Wrap the store in an `Arc` for sharing between requests.
    pub fn shared(self) -> Arc<dyn TupleStore> {
        Arc::new(self)
    }
}

impl TupleStore for MemoryStore {
    fn tuples_for_object(&self, object_type: &str, object_id: &str, relation: &str) -> Vec<Tuple> {
        let key: &dyn ObjectRelationRef = &(object_type, object_id, relation);
        self.by_object.get(key).cloned().unwrap_or_default()
    }

    fn object_ids(&self, object_type: &str) -> Vec<String> {
        let mut ids: Vec<String> = self
            .objects_by_type
            .get(object_type)
            .map_or_default(|set| set.iter().cloned().collect());
        ids.sort();
        ids
    }

    fn subject_refs(&self, subject_type: &str) -> Vec<String> {
        let mut refs: Vec<String> = self
            .subjects_by_type
            .get(subject_type)
            .map_or_default(|set| set.iter().cloned().collect());
        refs.sort();
        refs
    }
}

impl TupleStore for Arc<dyn TupleStore> {
    fn tuples_for_object(&self, object_type: &str, object_id: &str, relation: &str) -> Vec<Tuple> {
        self.as_ref()
            .tuples_for_object(object_type, object_id, relation)
    }

    fn object_ids(&self, object_type: &str) -> Vec<String> {
        self.as_ref().object_ids(object_type)
    }

    fn subject_refs(&self, subject_type: &str) -> Vec<String> {
        self.as_ref().subject_refs(subject_type)
    }
}

/// Merge candidate strings into a sorted, deduplicated list.
pub(crate) fn merge_sorted(values: impl IntoIterator<Item = String>) -> Vec<String> {
    let set: BTreeSet<String> = values.into_iter().collect();
    set.into_iter().collect()
}
