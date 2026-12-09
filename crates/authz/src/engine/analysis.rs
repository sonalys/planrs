use std::{
    borrow::Borrow,
    collections::{HashMap, HashSet},
    hash::{Hash, Hasher},
};

use crate::model::{DirectTypeRef, Model, RelationDefinition, Rewrite};

/// Borrowed lookup key for `(type_name, relation)` maps so lookups avoid
/// allocating two `String`s per frame.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct TypeRelationKey {
    pub(super) type_name: String,
    pub(super) relation: String,
}

impl TypeRelationKey {
    pub(super) fn new(type_name: impl Into<String>, relation: impl Into<String>) -> Self {
        Self {
            type_name: type_name.into(),
            relation: relation.into(),
        }
    }
}

pub(super) trait TypeRelationRef {
    fn parts(&self) -> (&str, &str);
}

impl TypeRelationRef for TypeRelationKey {
    fn parts(&self) -> (&str, &str) {
        (&self.type_name, &self.relation)
    }
}

impl TypeRelationRef for (&str, &str) {
    fn parts(&self) -> (&str, &str) {
        *self
    }
}

impl Hash for TypeRelationKey {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.parts().hash(state);
    }
}

impl<'a> Borrow<dyn TypeRelationRef + 'a> for TypeRelationKey {
    fn borrow(&self) -> &(dyn TypeRelationRef + 'a) {
        self
    }
}

impl PartialEq for dyn TypeRelationRef + '_ {
    fn eq(&self, other: &Self) -> bool {
        self.parts() == other.parts()
    }
}

impl Eq for dyn TypeRelationRef + '_ {}

impl Hash for dyn TypeRelationRef + '_ {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.parts().hash(state);
    }
}

#[derive(Clone, Debug)]
pub(super) struct RelationInfo {
    pub(super) recursive: bool,
    pub(super) closure_compatible: bool,
}

#[derive(Clone, Debug)]
pub(super) struct Analysis {
    relations: HashMap<TypeRelationKey, RelationInfo>,
    yielded_types: HashMap<TypeRelationKey, HashSet<String>>,
    reachable_relations: HashMap<TypeRelationKey, HashSet<(String, String)>>,
}

impl Analysis {
    pub(super) fn build(model: &Model) -> Self {
        let mut nodes: Vec<(String, String)> = Vec::new();
        for definition in &model.types {
            for relation in &definition.relations {
                nodes.push((definition.name.clone(), relation.name.clone()));
            }
        }
        let index: HashMap<TypeRelationKey, usize> = nodes
            .iter()
            .enumerate()
            .map(|(position, (ty, rel))| (TypeRelationKey::new(ty.clone(), rel.clone()), position))
            .collect();

        let mut edges: Vec<HashSet<usize>> = vec![HashSet::new(); nodes.len()];
        for definition in &model.types {
            for relation in &definition.relations {
                let from_key: &dyn TypeRelationRef =
                    &(definition.name.as_str(), relation.name.as_str());
                let Some(&from) = index.get(from_key) else {
                    continue;
                };
                relation.rewrite.walk(&mut |rewrite| match rewrite {
                    Rewrite::Computed { relation: computed } => {
                        let to_key: &dyn TypeRelationRef =
                            &(definition.name.as_str(), computed.as_str());
                        if let Some(&to) = index.get(to_key) {
                            edges[from].insert(to);
                        }
                    }
                    Rewrite::TupleToUserset { tupleset, computed } => {
                        let Some(linking) = definition
                            .relations
                            .iter()
                            .find(|item| item.name == *tupleset)
                        else {
                            return;
                        };
                        for direct in &linking.direct_types {
                            if direct.relation.is_some() || direct.wildcard {
                                continue;
                            }
                            let to_key: &dyn TypeRelationRef =
                                &(direct.type_name.as_str(), computed.as_str());
                            if let Some(&to) = index.get(to_key) {
                                edges[from].insert(to);
                            }
                        }
                    }
                    Rewrite::This
                    | Rewrite::Union { .. }
                    | Rewrite::Intersection { .. }
                    | Rewrite::Difference { .. } => {}
                });
                for direct in &relation.direct_types {
                    let Some(subject_relation) = &direct.relation else {
                        continue;
                    };
                    let to_key: &dyn TypeRelationRef =
                        &(direct.type_name.as_str(), subject_relation.as_str());
                    if let Some(&to) = index.get(to_key) {
                        edges[from].insert(to);
                    }
                }
            }
        }

        let recursive: Vec<bool> = (0..nodes.len())
            .map(|start| reaches_self(start, &edges))
            .collect();

        // Effective features propagate through computed relations. A relation
        // is safe to resolve with a flat tuple lookup only when neither it nor
        // any computed relation it reads has usersets, TTU, exclusions, or
        // intersections.
        let mut compatible: Vec<bool> = nodes
            .iter()
            .map(|(type_name, relation)| {
                model
                    .relation(type_name, relation)
                    .is_some_and(|definition| {
                        !definition.rewrite.has_tuple_to_userset()
                            && !definition.rewrite.has_difference()
                            && !definition.rewrite.has_intersection()
                            && !definition
                                .direct_types
                                .iter()
                                .any(DirectTypeRef::is_userset)
                    })
            })
            .collect();

        loop {
            let mut changed = false;
            for (position, (type_name, relation)) in nodes.iter().enumerate() {
                if !compatible[position] {
                    continue;
                }
                let Some(definition) = model.relation(type_name, relation) else {
                    continue;
                };
                let mut depends_on_incompatible = false;
                definition.rewrite.walk(&mut |rewrite| {
                    if let Rewrite::Computed { relation: computed } = rewrite {
                        let key: &dyn TypeRelationRef = &(type_name.as_str(), computed.as_str());
                        if let Some(&target) = index.get(key)
                            && !compatible[target]
                        {
                            depends_on_incompatible = true;
                        }
                    }
                });
                if depends_on_incompatible {
                    compatible[position] = false;
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }

        // Precompute which concrete subject types each (type, relation) may
        // yield, recursing through direct userset types (`group#member`),
        // computed relations, and TTU links via least-fixpoint iteration.
        let mut yielded: Vec<HashSet<String>> = vec![HashSet::new(); nodes.len()];
        loop {
            let mut changed = false;
            for (position, (type_name, relation)) in nodes.iter().enumerate() {
                let Some(definition) = model.relation(type_name, relation) else {
                    continue;
                };
                let next = collect_yielded_rewrite(
                    model,
                    type_name,
                    definition,
                    &definition.rewrite,
                    &yielded,
                    &index,
                );
                if next.len() > yielded[position].len() {
                    yielded[position] = next;
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }

        // Precompute reachable `(type, relation)` pairs for every relation
        // (used to prune unreachable userset filters in `list_subjects`).
        let mut reachable_relations = HashMap::with_capacity(nodes.len());
        for (start, (type_name, relation_name)) in nodes.iter().enumerate() {
            let mut reachable = HashSet::new();
            let mut stack = vec![start];
            let mut seen = HashSet::new();
            while let Some(node) = stack.pop() {
                if !seen.insert(node) {
                    continue;
                }
                reachable.insert(nodes[node].clone());
                stack.extend(edges[node].iter().copied());
            }
            reachable_relations.insert(
                TypeRelationKey::new(type_name.clone(), relation_name.clone()),
                reachable,
            );
        }

        let mut relations = HashMap::with_capacity(nodes.len());
        let mut yielded_types = HashMap::with_capacity(nodes.len());
        for (position, (type_name, relation_name)) in nodes.into_iter().enumerate() {
            let key = TypeRelationKey::new(type_name, relation_name);
            relations.insert(
                key.clone(),
                RelationInfo {
                    recursive: recursive[position],
                    closure_compatible: compatible[position],
                },
            );
            yielded_types.insert(key, std::mem::take(&mut yielded[position]));
        }

        Self {
            relations,
            yielded_types,
            reachable_relations,
        }
    }

    pub(super) fn get(&self, type_name: &str, relation: &str) -> Option<&RelationInfo> {
        let key: &dyn TypeRelationRef = &(type_name, relation);
        self.relations.get(key)
    }

    pub(super) fn relation_may_yield_type(
        &self,
        type_name: &str,
        relation: &str,
        wanted: &str,
    ) -> bool {
        let key: &dyn TypeRelationRef = &(type_name, relation);
        self.yielded_types
            .get(key)
            .is_some_and(|types| types.contains(wanted))
    }

    pub(super) fn reachable_relations(
        &self,
        type_name: &str,
        relation: &str,
    ) -> Option<&HashSet<(String, String)>> {
        let key: &dyn TypeRelationRef = &(type_name, relation);
        self.reachable_relations.get(key)
    }
}

fn collect_yielded_rewrite(
    model: &Model,
    type_name: &str,
    definition: &RelationDefinition,
    rewrite: &Rewrite,
    yielded: &[HashSet<String>],
    index: &HashMap<TypeRelationKey, usize>,
) -> HashSet<String> {
    match rewrite {
        Rewrite::This => {
            let mut out = HashSet::new();
            for direct in &definition.direct_types {
                if let Some(subject_relation) = &direct.relation {
                    let key: &dyn TypeRelationRef =
                        &(direct.type_name.as_str(), subject_relation.as_str());
                    if let Some(&target) = index.get(key) {
                        out.extend(yielded[target].iter().cloned());
                    }
                } else {
                    out.insert(direct.type_name.clone());
                }
            }
            out
        }
        Rewrite::Computed { relation: computed } => {
            let key: &dyn TypeRelationRef = &(type_name, computed.as_str());
            index
                .get(key)
                .map_or_default(|&target| yielded[target].clone())
        }
        Rewrite::TupleToUserset { tupleset, computed } => {
            let mut out = HashSet::new();
            if let Some(linking) = model.relation(type_name, tupleset) {
                for direct in &linking.direct_types {
                    if direct.relation.is_some() || direct.wildcard {
                        continue;
                    }
                    let key: &dyn TypeRelationRef = &(direct.type_name.as_str(), computed.as_str());
                    if let Some(&target) = index.get(key) {
                        out.extend(yielded[target].iter().cloned());
                    }
                }
            }
            out
        }
        Rewrite::Union { children } => {
            let mut out = HashSet::new();
            for child in children {
                out.extend(collect_yielded_rewrite(
                    model, type_name, definition, child, yielded, index,
                ));
            }
            out
        }
        Rewrite::Intersection { children } => {
            let mut iter = children.iter();
            let Some(first) = iter.next() else {
                return HashSet::new();
            };
            let mut out =
                collect_yielded_rewrite(model, type_name, definition, first, yielded, index);
            for child in iter {
                let child_set =
                    collect_yielded_rewrite(model, type_name, definition, child, yielded, index);
                out.retain(|ty| child_set.contains(ty));
            }
            out
        }
        Rewrite::Difference { base, .. } => {
            collect_yielded_rewrite(model, type_name, definition, base, yielded, index)
        }
    }
}

fn reaches_self(start: usize, edges: &[HashSet<usize>]) -> bool {
    let mut stack: Vec<usize> = edges[start].iter().copied().collect();
    let mut visited = HashSet::new();
    while let Some(node) = stack.pop() {
        if node == start {
            return true;
        }
        if !visited.insert(node) {
            continue;
        }
        stack.extend(edges[node].iter().copied());
    }
    false
}
