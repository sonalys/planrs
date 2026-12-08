use std::{
    cell::Cell,
    collections::{BTreeSet, HashSet},
};

use serde_json::{Value, json};

use crate::{
    error::{Error, Result},
    model::Rewrite,
    store::{Tuple, merge_sorted},
    types::{Object, Subject},
};

use super::{Engine, Limits, SubjectFilter, TraceEvidence, TraceNode};

#[derive(Clone, Debug)]
enum SubjectExpr {
    None,
    /// A direct tuple lookup on the object and relation.
    Direct {
        object: Object,
        relation: String,
    },
    TupleToUserset {
        object: Object,
        tupleset: String,
        computed: String,
    },
    Union(Vec<Self>),
    Intersection(Vec<Self>),
    Difference(Box<Self>, Box<Self>),
}

impl SubjectExpr {
    fn none() -> Self {
        Self::None
    }
}

pub(super) struct Resolver<'a> {
    engine: &'a Engine,
    context: &'a [Tuple],
    limits: Limits,
    /// List-subject walks count the final userset grant as a step, unlike
    /// checks and list-object walks.
    count_terminal_userset: bool,
    /// Nested `check_at` calls in progress. See [`MAX_CHECK_FRAMES`].
    frames: Cell<usize>,
}

/// Hard bound on nested checks, whatever the model analysis says about a
/// relation. `Limits` counts resolution steps the way the reference
/// implementation does, and a step is only recorded for relations the model
/// marks as recursive. Tuples that do not conform to the model (a userset
/// stored on a relation that declares none) recurse without recording steps;
/// this bound turns that into `ResolutionTooComplex` instead of a stack
/// overflow. It is far above what a conforming resolution needs.
const MAX_CHECK_FRAMES: usize = 512;

impl<'a> Resolver<'a> {
    pub(super) fn new(engine: &'a Engine, context: &'a [Tuple], limits: Limits) -> Self {
        Self {
            engine,
            context,
            limits,
            count_terminal_userset: false,
            frames: Cell::new(0),
        }
    }
}

impl Resolver<'_> {
    pub(super) fn check_at(
        &self,
        subject: &Subject,
        relation: &str,
        object: &Object,
        visited: &[String],
    ) -> Result<bool> {
        let frames = self.frames.get();
        if frames >= MAX_CHECK_FRAMES {
            return Err(Error::ResolutionTooComplex);
        }
        self.frames.set(frames + 1);
        let result = self.check_frame(subject, relation, object, visited);
        self.frames.set(frames);
        result
    }

    fn check_frame(
        &self,
        subject: &Subject,
        relation: &str,
        object: &Object,
        visited: &[String],
    ) -> Result<bool> {
        if visited.len() >= self.limits.check_depth {
            return Err(Error::ResolutionTooComplex);
        }
        let key = format!("{}:{}:{}", object.type_name, object.id, relation);
        if visited.contains(&key) {
            return Ok(false);
        }

        let Some(definition) = self.engine.relation_definition(&object.type_name, relation) else {
            return Ok(false);
        };

        // A userset subject on the object itself holds any relation its
        // userset relation implies. `document:1#editor` is a viewer of
        // document:1 when `viewer: ... or editor ...`, without a tuple.
        if let Some(subject_relation) = &subject.relation
            && subject.type_name() == object.type_name
            && subject.id() == object.id
        {
            let mut visiting = HashSet::new();
            if self.userset_implies(&object.type_name, subject_relation, relation, &mut visiting) {
                return Ok(true);
            }
        }

        // A userset grant resolved inline is a step in the reference
        // implementation: at the last step a userset grant makes the whole
        // resolution fail, even when another branch would allow it.
        if visited.len() >= self.limits.inline_depth
            && self.has_inline_userset_grant(object, relation)
        {
            return Err(Error::ResolutionTooComplex);
        }

        let recursive = self
            .engine
            .info(&object.type_name, relation)
            .is_some_and(|info| info.recursive);
        self.eval(
            &definition.rewrite,
            subject,
            object,
            relation,
            &key,
            recursive,
            visited,
            true,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn eval(
        &self,
        rewrite: &Rewrite,
        subject: &Subject,
        object: &Object,
        relation: &str,
        key: &str,
        recursive: bool,
        visited: &[String],
        allow_extend: bool,
    ) -> Result<bool> {
        match rewrite {
            Rewrite::This => self.direct(subject, object, relation, key, visited),
            Rewrite::Computed { relation: computed } => {
                self.check_at(subject, computed, object, visited)
            }
            Rewrite::TupleToUserset { tupleset, computed } => {
                let tuples = self.tuples_for_object(object, tupleset);
                let next_visited = if allow_extend && recursive {
                    extend_visited(visited, key)
                } else {
                    visited.to_vec()
                };
                for tuple in tuples {
                    if tuple.subject.is_userset() || tuple.subject.is_wildcard() {
                        continue;
                    }
                    if self.check_at(subject, computed, &tuple.subject.object, &next_visited)? {
                        return Ok(true);
                    }
                }
                Ok(false)
            }
            Rewrite::Union { children } => {
                for child in children {
                    if self.eval(
                        child,
                        subject,
                        object,
                        relation,
                        key,
                        recursive,
                        visited,
                        allow_extend,
                    )? {
                        return Ok(true);
                    }
                }
                Ok(false)
            }
            Rewrite::Intersection { children } => {
                for child in children {
                    if !self.eval(
                        child,
                        subject,
                        object,
                        relation,
                        key,
                        recursive,
                        visited,
                        allow_extend,
                    )? {
                        return Ok(false);
                    }
                }
                Ok(true)
            }
            Rewrite::Difference { base, subtract } => {
                if !self.eval(
                    base,
                    subject,
                    object,
                    relation,
                    key,
                    recursive,
                    visited,
                    allow_extend,
                )? {
                    return Ok(false);
                }
                // Exclusions never add a resolution step of their own.
                let excluded = self.eval(
                    subtract, subject, object, relation, key, recursive, visited, false,
                )?;
                Ok(!excluded)
            }
        }
    }

    fn direct(
        &self,
        subject: &Subject,
        object: &Object,
        relation: &str,
        key: &str,
        visited: &[String],
    ) -> Result<bool> {
        let tuples = self.tuples_for_object(object, relation);
        for tuple in &tuples {
            if tuple.subject == *subject {
                if self.count_terminal_userset
                    && tuple.subject.is_userset()
                    && visited.len() + 1 >= self.limits.check_depth
                {
                    return Err(Error::ResolutionTooComplex);
                }
                return Ok(true);
            }
            if tuple.subject.is_wildcard()
                && tuple.subject.type_name() == subject.type_name()
                && !subject.is_wildcard()
                && !subject.is_userset()
            {
                return Ok(true);
            }
            if let Some(target_relation) = &tuple.subject.relation {
                let target = Object::new(tuple.subject.type_name(), tuple.subject.id());
                let compatible = self
                    .engine
                    .info(&target.type_name, target_relation)
                    .is_none_or(|info| info.closure_compatible);
                let target_visited = if compatible {
                    visited.to_vec()
                } else {
                    extend_visited(visited, key)
                };
                if self.check_at(subject, target_relation, &target, &target_visited)? {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    /// Whether holding `subject_relation` as a userset on an object implies
    /// `target_relation` on the same object.
    fn userset_implies(
        &self,
        type_name: &str,
        subject_relation: &str,
        target_relation: &str,
        visiting: &mut HashSet<(String, String)>,
    ) -> bool {
        if subject_relation == target_relation {
            return true;
        }
        let key = (type_name.to_string(), target_relation.to_string());
        if !visiting.insert(key.clone()) {
            return false;
        }
        let result = match self.engine.relation_definition(type_name, target_relation) {
            Some(definition) => self.userset_rewrite_implies(
                type_name,
                subject_relation,
                &definition.rewrite,
                visiting,
            ),
            None => false,
        };
        visiting.remove(&key);
        result
    }

    fn userset_rewrite_implies(
        &self,
        type_name: &str,
        subject_relation: &str,
        rewrite: &Rewrite,
        visiting: &mut HashSet<(String, String)>,
    ) -> bool {
        match rewrite {
            Rewrite::Computed { relation } => {
                self.userset_implies(type_name, subject_relation, relation, visiting)
            }
            // The relation itself is always satisfied by its own userset; any
            // other relation name is not a direct match. A userset subject
            // does not inherit through a parent link either.
            Rewrite::This | Rewrite::TupleToUserset { .. } => false,
            Rewrite::Union { children } => children.iter().any(|child| {
                self.userset_rewrite_implies(type_name, subject_relation, child, visiting)
            }),
            Rewrite::Intersection { children } => children.iter().all(|child| {
                self.userset_rewrite_implies(type_name, subject_relation, child, visiting)
            }),
            Rewrite::Difference { base, subtract } => {
                self.userset_rewrite_implies(type_name, subject_relation, base, visiting)
                    && !self.userset_rewrite_implies(
                        type_name,
                        subject_relation,
                        subtract,
                        visiting,
                    )
            }
        }
    }

    fn has_inline_userset_grant(&self, object: &Object, relation: &str) -> bool {
        self.tuples_for_object(object, relation)
            .iter()
            .any(|tuple| {
                tuple
                    .subject
                    .relation
                    .as_ref()
                    .is_some_and(|target_relation| {
                        self.engine
                            .info(tuple.subject.type_name(), target_relation)
                            .is_none_or(|info| info.closure_compatible)
                    })
            })
    }

    fn tuples_for_object(&self, object: &Object, relation: &str) -> Vec<Tuple> {
        let mut tuples =
            self.engine
                .store
                .tuples_for_object(&object.type_name, &object.id, relation);
        tuples.extend(
            self.context
                .iter()
                .filter(|tuple| {
                    tuple.relation == relation
                        && tuple.object.type_name == object.type_name
                        && tuple.object.id == object.id
                })
                .cloned(),
        );
        tuples
    }

    pub(super) fn list_objects(
        &self,
        subject: &Subject,
        relation: &str,
        object_type: &str,
        after: Option<&str>,
    ) -> Result<Vec<String>> {
        if self.engine.model.type_definition(object_type).is_none()
            || self
                .engine
                .relation_definition(object_type, relation)
                .is_none()
        {
            return Ok(Vec::new());
        }

        let mut candidates = self.engine.store.object_ids(object_type);
        candidates.extend(
            self.context
                .iter()
                .filter(|tuple| tuple.object.type_name == object_type)
                .map(|tuple| tuple.object.id.clone()),
        );
        // A userset subject satisfies its own relation on its own object.
        if subject.type_name() == object_type && subject.relation.is_some() {
            candidates.push(subject.id().to_string());
        }
        let candidates = merge_sorted(candidates);

        let mut accessible = Vec::new();
        for id in candidates {
            if after.is_some_and(|after| id.as_str() <= after) {
                continue;
            }
            let object = Object::new(object_type, &id);
            if self.check_at(subject, relation, &object, &[])? {
                accessible.push(id);
            }
        }
        Ok(accessible)
    }

    pub(super) fn list_subjects(
        &self,
        object: &Object,
        relation: &str,
        filters: &[SubjectFilter],
        after: Option<&str>,
    ) -> Result<Vec<Subject>> {
        if self
            .engine
            .relation_definition(&object.type_name, relation)
            .is_none()
        {
            return Ok(Vec::new());
        }

        let filters = if filters.is_empty() {
            self.engine
                .model
                .subject_types()
                .into_iter()
                .map(|type_name| SubjectFilter {
                    type_name,
                    relation: None,
                })
                .collect()
        } else {
            filters.to_vec()
        };

        let mut accessible: Vec<Subject> = Vec::new();
        let mut seen = HashSet::new();
        let mut terminal_types = BTreeSet::new();

        let userset_resolver = Self {
            engine: self.engine,
            context: self.context,
            limits: self.limits,
            count_terminal_userset: true,
            frames: Cell::new(0),
        };
        let reachable = self.reachable_relations(&object.type_name, relation);

        for filter in &filters {
            if let Some(subject_relation) = &filter.relation {
                // A userset form the relation can never grant lists nothing,
                // however deep the tuple graph is.
                if !reachable.contains(&(filter.type_name.clone(), subject_relation.clone())) {
                    continue;
                }
                let mut ids = self.ids_of_type(&filter.type_name);
                if filter.type_name == object.type_name {
                    ids.push(object.id.clone());
                }
                ids.sort();
                ids.dedup();

                // Userset filters are answered by checking each userset on the
                // relevant object ids. This covers both stored usersets and
                // usersets that satisfy through self-reference.
                for id in ids {
                    let candidate = Subject::userset(&filter.type_name, &id, subject_relation);
                    let canonical = candidate.to_string_form();
                    if after.is_some_and(|after| canonical.as_str() <= after) {
                        continue;
                    }
                    if !seen.insert(canonical) {
                        continue;
                    }
                    if userset_resolver.check_at(&candidate, relation, object, &[])? {
                        accessible.push(candidate);
                    }
                }
            } else {
                terminal_types.insert(filter.type_name.clone());
            }
        }

        for type_name in terminal_types {
            let expression = self.subject_expr(object, relation);
            let has_wildcard =
                self.expr_has_wildcard(&expression, &type_name, 0, &mut HashSet::new())?;

            // A wildcard is returned as the wildcard token, never expanded.
            // Concrete subjects are added only for independent paths, so a
            // user who is reachable only through the wildcard is not listed
            // alongside it.
            if has_wildcard {
                let wildcard = Subject::new(&type_name, "*");
                let canonical = wildcard.to_string_form();
                if after.is_none_or(|after| canonical.as_str() > after) && seen.insert(canonical) {
                    accessible.push(wildcard);
                }
            }

            for candidate in self.universe(&type_name) {
                let canonical = candidate.to_string_form();
                if after.is_some_and(|after| canonical.as_str() <= after) {
                    continue;
                }
                if !seen.insert(canonical) {
                    continue;
                }
                let mut visiting = HashSet::new();
                if self.expr_membership(&expression, &candidate, 0, &mut visiting, !has_wildcard)? {
                    accessible.push(candidate);
                }
            }
        }

        accessible.sort_by(|left, right| {
            right
                .is_wildcard()
                .cmp(&left.is_wildcard())
                .then_with(|| left.to_string_form().cmp(&right.to_string_form()))
        });
        Ok(accessible)
    }

    // ------------------------------------------------------------------
    // Subject-set expressions
    // ------------------------------------------------------------------

    /// Build a subject-set expression for a relation on an object.
    ///
    /// Expressions are lazy: tuple-to-userset parents and userset members are
    /// only expanded when membership for a concrete candidate is evaluated.
    /// This keeps an unrelated deep chain from raising on every list.
    fn subject_expr(&self, object: &Object, relation: &str) -> SubjectExpr {
        let Some(definition) = self.engine.relation_definition(&object.type_name, relation) else {
            return SubjectExpr::none();
        };
        self.expr_for_rewrite(&definition.rewrite, object, relation)
    }

    fn expr_for_rewrite(&self, rewrite: &Rewrite, object: &Object, relation: &str) -> SubjectExpr {
        match rewrite {
            Rewrite::This => SubjectExpr::Direct {
                object: object.clone(),
                relation: relation.to_string(),
            },
            Rewrite::Computed { relation: computed } => {
                let Some(definition) = self.engine.relation_definition(&object.type_name, computed)
                else {
                    return SubjectExpr::none();
                };
                self.expr_for_rewrite(&definition.rewrite, object, computed)
            }
            Rewrite::TupleToUserset { tupleset, computed } => SubjectExpr::TupleToUserset {
                object: object.clone(),
                tupleset: tupleset.clone(),
                computed: computed.clone(),
            },
            Rewrite::Union { children } => SubjectExpr::Union(
                children
                    .iter()
                    .map(|child| self.expr_for_rewrite(child, object, relation))
                    .collect(),
            ),
            Rewrite::Intersection { children } => SubjectExpr::Intersection(
                children
                    .iter()
                    .map(|child| self.expr_for_rewrite(child, object, relation))
                    .collect(),
            ),
            Rewrite::Difference { base, subtract } => SubjectExpr::Difference(
                Box::new(self.expr_for_rewrite(base, object, relation)),
                Box::new(self.expr_for_rewrite(subtract, object, relation)),
            ),
        }
    }

    fn expr_membership(
        &self,
        expression: &SubjectExpr,
        subject: &Subject,
        depth: usize,
        visiting: &mut HashSet<String>,
        allow_wildcard: bool,
    ) -> Result<bool> {
        if depth >= self.limits.check_depth {
            return Err(Error::ResolutionTooComplex);
        }
        match expression {
            SubjectExpr::None => Ok(false),
            SubjectExpr::Direct { object, relation } => {
                for tuple in self.tuples_for_object(object, relation) {
                    if tuple.subject == *subject {
                        return Ok(true);
                    }
                    if allow_wildcard
                        && tuple.subject.is_wildcard()
                        && tuple.subject.type_name() == subject.type_name()
                        && !subject.is_userset()
                    {
                        return Ok(true);
                    }
                    let Some(term_relation) = &tuple.subject.relation else {
                        continue;
                    };
                    if !self.relation_may_yield_type(
                        tuple.subject.type_name(),
                        term_relation,
                        subject.type_name(),
                    ) {
                        continue;
                    }
                    if self.expr_membership_relation(
                        &tuple.subject.object,
                        term_relation,
                        subject,
                        depth + 1,
                        visiting,
                        allow_wildcard,
                    )? {
                        return Ok(true);
                    }
                }
                Ok(false)
            }
            SubjectExpr::TupleToUserset {
                object,
                tupleset,
                computed,
            } => {
                for tuple in self.tuples_for_object(object, tupleset) {
                    if tuple.subject.is_userset() || tuple.subject.is_wildcard() {
                        continue;
                    }
                    if !self.relation_may_yield_type(
                        tuple.subject.type_name(),
                        computed,
                        subject.type_name(),
                    ) {
                        continue;
                    }
                    if self.expr_membership_relation(
                        &tuple.subject.object,
                        computed,
                        subject,
                        depth + 1,
                        visiting,
                        allow_wildcard,
                    )? {
                        return Ok(true);
                    }
                }
                Ok(false)
            }
            SubjectExpr::Union(children) => {
                for child in children {
                    if self.expr_membership(child, subject, depth, visiting, allow_wildcard)? {
                        return Ok(true);
                    }
                }
                Ok(false)
            }
            SubjectExpr::Intersection(children) => {
                if children.is_empty() {
                    return Ok(false);
                }
                for child in children {
                    if !self.expr_membership(child, subject, depth, visiting, allow_wildcard)? {
                        return Ok(false);
                    }
                }
                Ok(true)
            }
            SubjectExpr::Difference(base, subtract) => {
                if !self.expr_membership(base, subject, depth, visiting, allow_wildcard)? {
                    return Ok(false);
                }
                let excluded =
                    self.expr_membership(subtract, subject, depth, visiting, allow_wildcard)?;
                Ok(!excluded)
            }
        }
    }

    fn expr_membership_relation(
        &self,
        object: &Object,
        relation: &str,
        subject: &Subject,
        depth: usize,
        visiting: &mut HashSet<String>,
        allow_wildcard: bool,
    ) -> Result<bool> {
        if depth >= self.limits.check_depth {
            return Err(Error::ResolutionTooComplex);
        }
        let key = format!("{}:{}:{}", object.type_name, object.id, relation);
        if !visiting.insert(key.clone()) {
            return Ok(false);
        }
        let expression = self.subject_expr(object, relation);
        let result = self.expr_membership(&expression, subject, depth, visiting, allow_wildcard);
        visiting.remove(&key);
        result
    }

    /// Whether a set expression contains the wildcard token for a type.
    ///
    /// A wildcard survives a union, must be present on every intersection
    /// operand, and survives a difference only when the subtracted side does
    /// not itself carry the same wildcard.
    fn expr_has_wildcard(
        &self,
        expression: &SubjectExpr,
        type_name: &str,
        depth: usize,
        visiting: &mut HashSet<String>,
    ) -> Result<bool> {
        if depth >= self.limits.check_depth {
            return Err(Error::ResolutionTooComplex);
        }
        match expression {
            SubjectExpr::None => Ok(false),
            SubjectExpr::Direct { object, relation } => Ok(self
                .tuples_for_object(object, relation)
                .iter()
                .any(|tuple| {
                    tuple.subject.is_wildcard() && tuple.subject.type_name() == type_name
                })),
            SubjectExpr::TupleToUserset {
                object,
                tupleset,
                computed,
            } => {
                for tuple in self.tuples_for_object(object, tupleset) {
                    if tuple.subject.is_userset() || tuple.subject.is_wildcard() {
                        continue;
                    }
                    if !self.relation_may_yield_type(tuple.subject.type_name(), computed, type_name)
                    {
                        continue;
                    }
                    if self.expr_relation_has_wildcard(
                        &tuple.subject.object,
                        computed,
                        type_name,
                        depth + 1,
                        visiting,
                    )? {
                        return Ok(true);
                    }
                }
                Ok(false)
            }
            SubjectExpr::Union(children) => {
                for child in children {
                    if self.expr_has_wildcard(child, type_name, depth, visiting)? {
                        return Ok(true);
                    }
                }
                Ok(false)
            }
            SubjectExpr::Intersection(children) => {
                if children.is_empty() {
                    return Ok(false);
                }
                for child in children {
                    if !self.expr_has_wildcard(child, type_name, depth, visiting)? {
                        return Ok(false);
                    }
                }
                Ok(true)
            }
            SubjectExpr::Difference(base, subtract) => Ok(self
                .expr_has_wildcard(base, type_name, depth, visiting)?
                && !self.expr_has_wildcard(subtract, type_name, depth, visiting)?),
        }
    }

    fn expr_relation_has_wildcard(
        &self,
        object: &Object,
        relation: &str,
        type_name: &str,
        depth: usize,
        visiting: &mut HashSet<String>,
    ) -> Result<bool> {
        let key = format!("{}:{}:{}", object.type_name, object.id, relation);
        if !visiting.insert(key.clone()) {
            return Ok(false);
        }
        let expression = self.subject_expr(object, relation);
        let result = self.expr_has_wildcard(&expression, type_name, depth, visiting);
        visiting.remove(&key);
        result
    }

    /// Every `(type, relation)` pair the resolver can reach from a relation.
    ///
    /// This is a necessary condition for a userset filter: a userset form
    /// that never appears in the relation's reachable graph can never match.
    fn reachable_relations(&self, object_type: &str, relation: &str) -> HashSet<(String, String)> {
        let mut reachable = HashSet::new();
        let mut stack = vec![(object_type.to_string(), relation.to_string())];
        while let Some((type_name, relation_name)) = stack.pop() {
            if !reachable.insert((type_name.clone(), relation_name.clone())) {
                continue;
            }
            let Some(definition) = self.engine.relation_definition(&type_name, &relation_name)
            else {
                continue;
            };
            for direct in &definition.direct_types {
                if let Some(subject_relation) = &direct.relation {
                    stack.push((direct.type_name.clone(), subject_relation.clone()));
                }
            }
            definition.rewrite.walk(&mut |rewrite| match rewrite {
                Rewrite::Computed { relation: computed } => {
                    stack.push((type_name.clone(), computed.clone()));
                }
                Rewrite::TupleToUserset { tupleset, computed } => {
                    if let Some(linking) =
                        self.engine
                            .model
                            .type_definition(&type_name)
                            .and_then(|definition| {
                                definition
                                    .relations
                                    .iter()
                                    .find(|item| item.name == *tupleset)
                            })
                    {
                        for direct in &linking.direct_types {
                            if !direct.wildcard {
                                stack.push((direct.type_name.clone(), computed.clone()));
                            }
                        }
                    }
                }
                Rewrite::This
                | Rewrite::Union { .. }
                | Rewrite::Intersection { .. }
                | Rewrite::Difference { .. } => {}
            });
        }
        reachable
    }

    /// Whether a relation can ever produce a subject of `wanted`. Used to skip
    /// userset and parent walks that cannot possibly match the requested
    /// filter, so an unrelated deep chain does not raise on every list.
    fn relation_may_yield_type(&self, type_name: &str, relation: &str, wanted: &str) -> bool {
        self.relation_may_yield_type_inner(type_name, relation, wanted, &mut HashSet::new())
    }

    fn relation_may_yield_type_inner(
        &self,
        type_name: &str,
        relation: &str,
        wanted: &str,
        visiting: &mut HashSet<(String, String)>,
    ) -> bool {
        let key = (type_name.to_string(), relation.to_string());
        if !visiting.insert(key.clone()) {
            return false;
        }
        let result = match self.engine.relation_definition(type_name, relation) {
            Some(definition) => {
                let mut may_yield = false;
                definition.rewrite.walk(&mut |rewrite| match rewrite {
                    Rewrite::This => {
                        may_yield |= definition
                            .direct_types
                            .iter()
                            .any(|direct| direct.type_name == wanted);
                    }
                    Rewrite::Computed { relation: computed } => {
                        may_yield |= self
                            .relation_may_yield_type_inner(type_name, computed, wanted, visiting);
                    }
                    Rewrite::TupleToUserset { tupleset, computed } => {
                        if let Some(linking) = self
                            .engine
                            .model
                            .type_definition(type_name)
                            .and_then(|definition| {
                                definition
                                    .relations
                                    .iter()
                                    .find(|item| item.name == *tupleset)
                            })
                        {
                            for direct in &linking.direct_types {
                                if direct.relation.is_some() || direct.wildcard {
                                    continue;
                                }
                                may_yield |= self.relation_may_yield_type_inner(
                                    &direct.type_name,
                                    computed,
                                    wanted,
                                    visiting,
                                );
                            }
                        }
                    }
                    Rewrite::Union { .. }
                    | Rewrite::Intersection { .. }
                    | Rewrite::Difference { .. } => {}
                });
                may_yield
            }
            None => false,
        };
        visiting.remove(&key);
        result
    }

    /// Every known object id of a type, from both subject and object positions.
    fn ids_of_type(&self, type_name: &str) -> Vec<String> {
        let mut ids = BTreeSet::new();
        for id in self.engine.store.object_ids(type_name) {
            ids.insert(id);
        }
        for raw in self.engine.store.subject_refs(type_name) {
            if let Ok(subject) = Subject::parse(&raw)
                && !subject.is_wildcard()
            {
                ids.insert(subject.object.id);
            }
        }
        for tuple in self.context {
            if tuple.object.type_name == type_name {
                ids.insert(tuple.object.id.clone());
            }
            if tuple.subject.type_name() == type_name && !tuple.subject.is_wildcard() {
                ids.insert(tuple.subject.object.id.clone());
            }
        }
        ids.into_iter().collect()
    }

    /// Known concrete subjects of a type.
    fn universe(&self, type_name: &str) -> BTreeSet<Subject> {
        let mut subjects = BTreeSet::new();
        let mut consider = |raw: &str| {
            if let Ok(subject) = Subject::parse(raw)
                && !subject.is_userset()
                && !subject.is_wildcard()
            {
                subjects.insert(subject);
            }
        };
        for raw in self.engine.store.subject_refs(type_name) {
            consider(&raw);
        }
        for tuple in self.context {
            if tuple.subject.type_name() == type_name {
                consider(&tuple.subject.to_string_form());
            }
        }
        subjects
    }

    pub(super) fn expand(
        &self,
        object: &Object,
        relation: &str,
        subject_type: Option<&str>,
        max_leaf: Option<usize>,
    ) -> Value {
        let name = format!("{object}#{relation}");
        let node = match self.engine.relation_definition(&object.type_name, relation) {
            Some(definition) => self.expand_rewrite(
                &definition.rewrite,
                object,
                relation,
                &name,
                subject_type,
                max_leaf,
            ),
            None => json!({
                "name": name,
                "leaf": { "users": { "users": [] } }
            }),
        };
        json!({ "root": node })
    }

    fn expand_rewrite(
        &self,
        rewrite: &Rewrite,
        object: &Object,
        relation: &str,
        name: &str,
        subject_type: Option<&str>,
        max_leaf: Option<usize>,
    ) -> Value {
        match rewrite {
            Rewrite::This => {
                let mut users: Vec<String> = self
                    .tuples_for_object(object, relation)
                    .into_iter()
                    .map(|tuple| tuple.subject.to_string_form())
                    .filter(|subject| {
                        subject_type.is_none_or(|expected| {
                            subject
                                .split_once(':')
                                .is_some_and(|(type_name, _)| type_name == expected)
                        })
                    })
                    .collect();
                users.sort();
                users.dedup();
                let mut truncated = false;
                if let Some(max) = max_leaf.filter(|max| *max > 0)
                    && users.len() > max
                {
                    users.truncate(max);
                    truncated = true;
                }
                let mut users_object = json!({ "users": users });
                if truncated {
                    users_object["users_truncated"] = json!(true);
                }
                json!({ "name": name, "leaf": { "users": users_object } })
            }
            Rewrite::Computed { relation: computed } => json!({
                "name": name,
                "leaf": {
                    "computed": { "userset": format!("{object}#{computed}") }
                }
            }),
            Rewrite::TupleToUserset { tupleset, computed } => {
                let parents: Vec<Value> = self
                    .tuples_for_object(object, tupleset)
                    .into_iter()
                    .filter(|tuple| !tuple.subject.is_userset())
                    .map(|tuple| {
                        json!({ "userset": format!("{}#{computed}", tuple.subject.object) })
                    })
                    .collect();
                json!({
                    "name": name,
                    "leaf": {
                        "tuple_to_userset": {
                            "tupleset": { "object": format!("{object}#{tupleset}") },
                            "computed": parents
                        }
                    }
                })
            }
            Rewrite::Union { children } => json!({
                "name": name,
                "union": {
                    "nodes": children.iter().map(|child| self.expand_rewrite(
                        child, object, relation, name, subject_type, max_leaf
                    )).collect::<Vec<_>>()
                }
            }),
            Rewrite::Intersection { children } => json!({
                "name": name,
                "intersection": {
                    "nodes": children.iter().map(|child| self.expand_rewrite(
                        child, object, relation, name, subject_type, max_leaf
                    )).collect::<Vec<_>>()
                }
            }),
            Rewrite::Difference { base, subtract } => json!({
                "name": name,
                "difference": {
                    "base": self.expand_rewrite(
                        base, object, relation, name, subject_type, max_leaf
                    ),
                    "subtract": self.expand_rewrite(
                        subtract, object, relation, name, subject_type, max_leaf
                    )
                }
            }),
        }
    }

    pub(super) fn trace(
        &self,
        subject: &Subject,
        relation: &str,
        object: &Object,
        visited: &[String],
        budget: &mut usize,
    ) -> TraceNode {
        let Some(definition) = self.engine.relation_definition(&object.type_name, relation) else {
            return TraceNode::new("sentinel", format!("{object}#{relation}"), false);
        };
        let result = self
            .check_at(subject, relation, object, visited)
            .unwrap_or(false);
        let mut node = TraceNode::new("userset", format!("{object}#{relation}"), result);
        if *budget <= 1 {
            *budget = 0;
            return node;
        }
        *budget -= 1;

        match &definition.rewrite {
            Rewrite::Union { children } | Rewrite::Intersection { children } => {
                for child in children {
                    if *budget == 0 {
                        break;
                    }
                    node.children.push(
                        self.trace_rewrite(subject, child, relation, object, visited, budget),
                    );
                }
            }
            Rewrite::Difference { base, subtract } => {
                if *budget > 0 {
                    node.children
                        .push(self.trace_rewrite(subject, base, relation, object, visited, budget));
                }
                if *budget > 0 {
                    node.children.push(
                        self.trace_rewrite(subject, subtract, relation, object, visited, budget),
                    );
                }
            }
            Rewrite::This => {
                let mut evidence = Vec::new();
                for tuple in self.tuples_for_object(object, relation) {
                    if tuple.subject == *subject || tuple.subject.is_wildcard() {
                        evidence.push(TraceEvidence {
                            subject_type: tuple.subject.type_name().to_string(),
                            subject_id: tuple.subject.id().to_string(),
                            relation: tuple.relation.clone(),
                            object_type: tuple.object.type_name.clone(),
                            object_id: tuple.object.id.clone(),
                        });
                    }
                }
                node.evidence = evidence;
            }
            Rewrite::Computed { .. } | Rewrite::TupleToUserset { .. } => {
                let child = self.trace_rewrite(
                    subject,
                    &definition.rewrite,
                    relation,
                    object,
                    visited,
                    budget,
                );
                node.children.push(child);
            }
        }
        node
    }

    fn trace_rewrite(
        &self,
        subject: &Subject,
        rewrite: &Rewrite,
        relation: &str,
        object: &Object,
        visited: &[String],
        budget: &mut usize,
    ) -> TraceNode {
        match rewrite {
            Rewrite::Computed { relation: computed } => {
                let result = self
                    .check_at(subject, computed, object, visited)
                    .unwrap_or(false);
                TraceNode::new("computed", format!("{object}#{computed}"), result)
            }
            Rewrite::TupleToUserset { tupleset, computed } => {
                let mut node = TraceNode::new(
                    "tuple_to_userset",
                    format!("{computed} from {tupleset}"),
                    false,
                );
                for tuple in self.tuples_for_object(object, tupleset) {
                    if *budget == 0 {
                        break;
                    }
                    if tuple.subject.is_userset() {
                        continue;
                    }
                    *budget -= 1;
                    let child =
                        self.trace(subject, computed, &tuple.subject.object, visited, budget);
                    node.result |= child.result;
                    node.children.push(child);
                }
                node
            }
            Rewrite::This => {
                let mut node = TraceNode::new("direct", "direct grant", false);
                for tuple in self.tuples_for_object(object, relation) {
                    if tuple.subject == *subject {
                        node.result = true;
                    }
                    if tuple.subject == *subject || tuple.subject.is_wildcard() {
                        node.evidence.push(TraceEvidence {
                            subject_type: tuple.subject.type_name().to_string(),
                            subject_id: tuple.subject.id().to_string(),
                            relation: tuple.relation.clone(),
                            object_type: tuple.object.type_name.clone(),
                            object_id: tuple.object.id.clone(),
                        });
                    }
                }
                node
            }
            Rewrite::Union { children } | Rewrite::Intersection { children } => {
                let mut node = TraceNode::new(
                    if matches!(rewrite, Rewrite::Union { .. }) {
                        "union"
                    } else {
                        "intersection"
                    },
                    "combined",
                    false,
                );
                for child in children {
                    if *budget == 0 {
                        break;
                    }
                    *budget -= 1;
                    node.children.push(
                        self.trace_rewrite(subject, child, relation, object, visited, budget),
                    );
                }
                node.result = node.children.iter().any(|child| child.result);
                node
            }
            Rewrite::Difference { base, subtract } => {
                let mut node = TraceNode::new("difference", "exclusion", false);
                if *budget > 0 {
                    *budget -= 1;
                    let base_node =
                        self.trace_rewrite(subject, base, relation, object, visited, budget);
                    node.result = base_node.result;
                    node.children.push(base_node);
                }
                if *budget > 0 {
                    *budget -= 1;
                    let subtract_node =
                        self.trace_rewrite(subject, subtract, relation, object, visited, budget);
                    node.result &= !subtract_node.result;
                    node.children.push(subtract_node);
                }
                node
            }
        }
    }
}

fn extend_visited(visited: &[String], key: &str) -> Vec<String> {
    let mut next = visited.to_vec();
    next.push(key.to_string());
    next
}
