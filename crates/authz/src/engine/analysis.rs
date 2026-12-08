use std::collections::{HashMap, HashSet};

use crate::model::{DirectTypeRef, Model, Rewrite};

#[derive(Clone, Debug)]
pub(super) struct RelationInfo {
    pub(super) recursive: bool,
    pub(super) closure_compatible: bool,
}

#[derive(Clone, Debug)]
pub(super) struct Analysis {
    relations: HashMap<(String, String), RelationInfo>,
}

impl Analysis {
    pub(super) fn build(model: &Model) -> Self {
        let mut nodes: Vec<(String, String)> = Vec::new();
        for definition in &model.types {
            for relation in &definition.relations {
                nodes.push((definition.name.clone(), relation.name.clone()));
            }
        }
        let index: HashMap<(String, String), usize> = nodes
            .iter()
            .enumerate()
            .map(|(position, node)| (node.clone(), position))
            .collect();

        let mut edges: Vec<HashSet<usize>> = vec![HashSet::new(); nodes.len()];
        for definition in &model.types {
            for relation in &definition.relations {
                let Some(&from) = index.get(&(definition.name.clone(), relation.name.clone()))
                else {
                    continue;
                };
                relation.rewrite.walk(&mut |rewrite| match rewrite {
                    Rewrite::Computed { relation: computed } => {
                        if let Some(&to) = index.get(&(definition.name.clone(), computed.clone())) {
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
                            if let Some(&to) =
                                index.get(&(direct.type_name.clone(), computed.clone()))
                            {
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
                    if let Some(&to) =
                        index.get(&(direct.type_name.clone(), subject_relation.clone()))
                    {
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
                    if let Rewrite::Computed { relation: computed } = rewrite
                        && let Some(&target) = index.get(&(type_name.clone(), computed.clone()))
                        && !compatible[target]
                    {
                        depends_on_incompatible = true;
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

        let mut relations = HashMap::new();
        for (position, (type_name, relation_name)) in nodes.iter().enumerate() {
            relations.insert(
                (type_name.clone(), relation_name.clone()),
                RelationInfo {
                    recursive: recursive[position],
                    closure_compatible: compatible[position],
                },
            );
        }

        Self { relations }
    }

    pub(super) fn get(&self, type_name: &str, relation: &str) -> Option<&RelationInfo> {
        self.relations
            .get(&(type_name.to_string(), relation.to_string()))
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
