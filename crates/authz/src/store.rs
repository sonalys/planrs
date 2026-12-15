use std::{
    borrow::{Borrow, Cow},
    collections::{BTreeSet, HashMap, HashSet},
    hash::{Hash, Hasher},
    sync::{Arc, OnceLock},
};

use crate::{
    Object, Subject,
    error::{Error, Result},
    types::RelationshipTuple,
};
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
pub trait TupleStore: Send + Sync {
    fn tuples_for_object(&self, object_type: &str, object_id: &str, relation: &str) -> Vec<Tuple>;
    fn tuples_for_object_ref<'a>(
        &'a self,
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> Cow<'a, [Tuple]> {
        Cow::Owned(self.tuples_for_object(object_type, object_id, relation))
    }
    fn object_ids(&self, object_type: &str) -> Vec<String>;
    fn subject_refs(&self, subject_type: &str) -> Vec<String>;
}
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
#[derive(Debug, Default)]
pub struct MemoryStore {
    by_object: HashMap<ObjectRelationKey, Vec<Tuple>>,
    count: usize,
    objects_by_type: OnceLock<HashMap<String, Vec<String>>>,
    subjects_by_type: OnceLock<HashMap<String, Vec<String>>>,
}

impl Clone for MemoryStore {
    fn clone(&self) -> Self {
        Self {
            by_object: self.by_object.clone(),
            count: self.count,
            objects_by_type: OnceLock::new(),
            subjects_by_type: OnceLock::new(),
        }
    }
}

impl MemoryStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_capacity(capacity: usize) -> Self {
        Self {
            by_object: HashMap::with_capacity(capacity),
            count: 0,
            objects_by_type: OnceLock::new(),
            subjects_by_type: OnceLock::new(),
        }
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

    pub fn insert(&mut self, tuple: Tuple) {
        let lookup: &dyn ObjectRelationRef = &(
            tuple.object.type_name.as_str(),
            tuple.object.id.as_str(),
            tuple.relation.as_str(),
        );
        if let Some(bucket) = self.by_object.get_mut(lookup) {
            if bucket.contains(&tuple) {
                return;
            }
            bucket.push(tuple);
        } else {
            let key = ObjectRelationKey::new(
                tuple.object.type_name.clone(),
                tuple.object.id.clone(),
                tuple.relation.clone(),
            );
            self.by_object.insert(key, vec![tuple]);
        }
        self.count += 1;
        if self.objects_by_type.get().is_some() {
            let _ = self.objects_by_type.take();
        }
        if self.subjects_by_type.get().is_some() {
            let _ = self.subjects_by_type.take();
        }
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
        self.count
    }

    pub fn is_empty(&self) -> bool {
        self.count == 0
    }

    pub fn tuples_for_object_slice(
        &self,
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> &[Tuple] {
        let key: &dyn ObjectRelationRef = &(object_type, object_id, relation);
        self.by_object.get(key).map_or(&[], Vec::as_slice)
    }

    pub fn tuples(&self) -> Vec<Tuple> {
        let mut tuples: Vec<Tuple> = self.by_object.values().flatten().cloned().collect();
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

    pub fn shared(self) -> Arc<dyn TupleStore> {
        Arc::new(self)
    }

    fn objects_index(&self) -> &HashMap<String, Vec<String>> {
        self.objects_by_type.get_or_init(|| {
            let mut by_type: HashMap<String, HashSet<String>> = HashMap::new();
            for key in self.by_object.keys() {
                by_type
                    .entry(key.object_type.clone())
                    .or_default()
                    .insert(key.object_id.clone());
            }
            by_type
                .into_iter()
                .map(|(type_name, ids)| {
                    let mut sorted: Vec<String> = ids.into_iter().collect();
                    sorted.sort();
                    (type_name, sorted)
                })
                .collect()
        })
    }

    fn subjects_index(&self) -> &HashMap<String, Vec<String>> {
        self.subjects_by_type.get_or_init(|| {
            let mut by_type: HashMap<String, HashSet<String>> = HashMap::new();
            for tuple in self.by_object.values().flatten() {
                by_type
                    .entry(tuple.subject.type_name().to_string())
                    .or_default()
                    .insert(tuple.subject.to_string_form());
            }
            by_type
                .into_iter()
                .map(|(type_name, refs)| {
                    let mut sorted: Vec<String> = refs.into_iter().collect();
                    sorted.sort();
                    (type_name, sorted)
                })
                .collect()
        })
    }
}

impl TupleStore for MemoryStore {
    fn tuples_for_object(&self, object_type: &str, object_id: &str, relation: &str) -> Vec<Tuple> {
        self.tuples_for_object_slice(object_type, object_id, relation)
            .to_vec()
    }

    fn tuples_for_object_ref<'a>(
        &'a self,
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> Cow<'a, [Tuple]> {
        Cow::Borrowed(self.tuples_for_object_slice(object_type, object_id, relation))
    }

    fn object_ids(&self, object_type: &str) -> Vec<String> {
        self.objects_index()
            .get(object_type)
            .cloned()
            .unwrap_or_default()
    }

    fn subject_refs(&self, subject_type: &str) -> Vec<String> {
        self.subjects_index()
            .get(subject_type)
            .cloned()
            .unwrap_or_default()
    }
}

impl TupleStore for Arc<dyn TupleStore> {
    fn tuples_for_object(&self, object_type: &str, object_id: &str, relation: &str) -> Vec<Tuple> {
        self.as_ref()
            .tuples_for_object(object_type, object_id, relation)
    }

    fn tuples_for_object_ref<'a>(
        &'a self,
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> Cow<'a, [Tuple]> {
        self.as_ref()
            .tuples_for_object_ref(object_type, object_id, relation)
    }

    fn object_ids(&self, object_type: &str) -> Vec<String> {
        self.as_ref().object_ids(object_type)
    }

    fn subject_refs(&self, subject_type: &str) -> Vec<String> {
        self.as_ref().subject_refs(subject_type)
    }
}
pub(crate) fn merge_sorted(values: impl IntoIterator<Item = String>) -> Vec<String> {
    let set: BTreeSet<String> = values.into_iter().collect();
    set.into_iter().collect()
}
