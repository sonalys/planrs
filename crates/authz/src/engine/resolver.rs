use std::{
    borrow::Borrow,
    cell::{Cell, RefCell},
    cmp::Ordering,
    collections::{BTreeSet, HashMap, HashSet},
    hash::{Hash, Hasher},
};

use serde_json::{Value, json};

use crate::{
    error::{Error, Result},
    model::Rewrite,
    store::{ObjectRelationKey, ObjectRelationRef, Tuple, merge_sorted},
    types::{Object, Subject},
};

use super::{Engine, Limits, SubjectFilter, TraceEvidence, TraceNode};

/// Borrowed lookup key for `(object_type, object_id, relation, depth)` memos so
/// cache hits allocate zero `String`s.
#[derive(Clone, Debug, PartialEq, Eq)]
struct DepthMemoKey {
    object_type: String,
    object_id: String,
    relation: String,
    depth: usize,
}

impl DepthMemoKey {
    fn new(object_type: &str, object_id: &str, relation: &str, depth: usize) -> Self {
        Self {
            object_type: object_type.to_string(),
            object_id: object_id.to_string(),
            relation: relation.to_string(),
            depth,
        }
    }
}

trait DepthMemoRef {
    fn parts(&self) -> (&str, &str, &str, usize);
}

impl DepthMemoRef for DepthMemoKey {
    fn parts(&self) -> (&str, &str, &str, usize) {
        (
            &self.object_type,
            &self.object_id,
            &self.relation,
            self.depth,
        )
    }
}

impl DepthMemoRef for (&str, &str, &str, usize) {
    fn parts(&self) -> (&str, &str, &str, usize) {
        *self
    }
}

impl Hash for DepthMemoKey {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.parts().hash(state);
    }
}

impl<'a> Borrow<dyn DepthMemoRef + 'a> for DepthMemoKey {
    fn borrow(&self) -> &(dyn DepthMemoRef + 'a) {
        self
    }
}

impl PartialEq for dyn DepthMemoRef + '_ {
    fn eq(&self, other: &Self) -> bool {
        self.parts() == other.parts()
    }
}

impl Eq for dyn DepthMemoRef + '_ {}

impl Hash for dyn DepthMemoRef + '_ {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.parts().hash(state);
    }
}

/// Finite or cofinite concrete subject set for a single subject type during
/// `list_subjects`.
///
/// Invariants:
/// * `users` and `excluded` are always disjoint.
/// * When `wildcard == true`, concrete subject `u` is a member iff
///   `!excluded.contains(u)`. `users` holds concrete subjects explicitly named
///   or re-included beside `type:*`.
/// * When `wildcard == false`, concrete subject `u` is a member iff
///   `users.contains(u)`. `excluded` records concrete subjects explicitly
///   removed by a top-level `Difference` so an enclosing wildcard `Difference`
///   can list re-included users beside `type:*` (`OpenFGA` v1.23.0 / Melange
///   v0.11.1 #154).
#[derive(Clone, Debug, Default)]
struct SubjectSet {
    wildcard: bool,
    users: BTreeSet<Subject>,
    excluded: BTreeSet<Subject>,
}

impl SubjectSet {
    fn empty() -> Self {
        Self::default()
    }

    fn wildcard() -> Self {
        Self {
            wildcard: true,
            users: BTreeSet::new(),
            excluded: BTreeSet::new(),
        }
    }

    fn single(subject: Subject) -> Self {
        let mut users = BTreeSet::new();
        users.insert(subject);
        Self {
            wildcard: false,
            users,
            excluded: BTreeSet::new(),
        }
    }

    fn is_empty_concrete(&self) -> bool {
        !self.wildcard && self.users.is_empty()
    }

    fn contains(&self, subject: &Subject) -> bool {
        if self.wildcard {
            !self.excluded.contains(subject)
        } else {
            self.users.contains(subject)
        }
    }

    fn union(self, other: Self) -> Self {
        let wildcard = self.wildcard || other.wildcard;
        let mut users = self.users;
        users.extend(other.users);
        let excluded = match (self.wildcard, other.wildcard) {
            (true, true) => self
                .excluded
                .intersection(&other.excluded)
                .cloned()
                .collect(),
            (true, false) => self
                .excluded
                .into_iter()
                .filter(|u| !users.contains(u))
                .collect(),
            (false, true) => other
                .excluded
                .into_iter()
                .filter(|u| !users.contains(u))
                .collect(),
            // OpenFGA: a non-wildcard union drops per-operand `excluded`
            // markers so users removed from one branch are not re-included
            // through an enclosing wildcard exclusion.
            (false, false) => BTreeSet::new(),
        };
        users.retain(|u| !excluded.contains(u));
        Self {
            wildcard,
            users,
            excluded,
        }
    }

    fn intersection(self, other: Self) -> Self {
        let wildcard = self.wildcard && other.wildcard;
        let mut users = BTreeSet::new();
        for u in &self.users {
            if other.contains(u) {
                users.insert(u.clone());
            }
        }
        for u in &other.users {
            if self.contains(u) {
                users.insert(u.clone());
            }
        }
        let excluded = if wildcard {
            let mut excluded = self.excluded;
            excluded.extend(other.excluded);
            excluded
        } else {
            BTreeSet::new()
        };
        users.retain(|u| !excluded.contains(u));
        Self {
            wildcard,
            users,
            excluded,
        }
    }

    fn difference(self, subtract: Self) -> Self {
        let wildcard = self.wildcard && !subtract.wildcard;
        let mut users = BTreeSet::new();
        for u in &self.users {
            if !subtract.contains(u) {
                users.insert(u.clone());
            }
        }
        if self.wildcard {
            for u in &subtract.excluded {
                if self.contains(u) && !subtract.contains(u) {
                    users.insert(u.clone());
                }
            }
        }
        let excluded = if wildcard {
            let mut excluded = self.excluded;
            excluded.extend(subtract.users);
            excluded
        } else {
            self.users
                .into_iter()
                .filter(|u| subtract.contains(u))
                .collect()
        };
        users.retain(|u| !excluded.contains(u));
        Self {
            wildcard,
            users,
            excluded,
        }
    }
}

struct TraceBudget {
    remaining: usize,
    truncated: bool,
}

impl TraceBudget {
    fn new(max_nodes: usize) -> Self {
        Self {
            remaining: max_nodes.max(1),
            truncated: false,
        }
    }

    fn try_take(&mut self) -> bool {
        if self.remaining == 0 {
            self.truncated = true;
            false
        } else {
            self.remaining -= 1;
            true
        }
    }
}

pub(super) struct Resolver<'a> {
    engine: &'a Engine,
    context: &'a [Tuple],
    context_by_object: Option<HashMap<ObjectRelationKey, Vec<Tuple>>>,
    limits: Limits,
    /// List-subject walks count the final userset grant as a step, unlike
    /// checks and list-object walks.
    count_terminal_userset: bool,
    /// Nested resolution calls in progress. See [`MAX_CHECK_FRAMES`].
    frames: Cell<usize>,
    /// Subject currently cached in `check_memo`.
    check_memo_subject: RefCell<Option<Subject>>,
    /// Cycle-safe memoization table for `check_at`, keyed by
    /// `(object_type, object_id, relation, depth)`. Entries are only stored
    /// when evaluation succeeded (`Ok`) without encountering any active cycle.
    check_memo: RefCell<HashMap<DepthMemoKey, bool>>,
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
        let context_by_object = if context.is_empty() {
            None
        } else {
            let mut map: HashMap<ObjectRelationKey, Vec<Tuple>> = HashMap::new();
            for tuple in context {
                let entry = map
                    .entry(ObjectRelationKey::new(
                        tuple.object.type_name.clone(),
                        tuple.object.id.clone(),
                        tuple.relation.clone(),
                    ))
                    .or_default();
                if !entry.contains(tuple) {
                    entry.push(tuple.clone());
                }
            }
            Some(map)
        };
        Self {
            engine,
            context,
            context_by_object,
            limits,
            count_terminal_userset: false,
            frames: Cell::new(0),
            check_memo_subject: RefCell::new(None),
            check_memo: RefCell::new(HashMap::new()),
        }
    }

    fn reset_memo_for_subject(&self, subject: &Subject) {
        let needs_reset = self
            .check_memo_subject
            .borrow()
            .as_ref()
            .is_none_or(|current| current != subject);
        if needs_reset {
            self.check_memo.borrow_mut().clear();
            *self.check_memo_subject.borrow_mut() = Some(subject.clone());
        }
    }
}

impl Resolver<'_> {
    pub(super) fn check(&self, subject: &Subject, relation: &str, object: &Object) -> Result<bool> {
        self.reset_memo_for_subject(subject);
        let mut active = Vec::new();
        let mut hit_cycle = false;
        self.check_at(subject, relation, object, 0, &mut active, &mut hit_cycle)
    }

    fn check_at(
        &self,
        subject: &Subject,
        relation: &str,
        object: &Object,
        depth: usize,
        active: &mut Vec<ObjectRelationKey>,
        hit_cycle: &mut bool,
    ) -> Result<bool> {
        let frames = self.frames.get();
        if frames >= MAX_CHECK_FRAMES {
            return Err(Error::ResolutionTooComplex);
        }
        self.frames.set(frames + 1);
        let result = self.check_frame(subject, relation, object, depth, active, hit_cycle);
        self.frames.set(frames);
        result
    }

    fn check_frame(
        &self,
        subject: &Subject,
        relation: &str,
        object: &Object,
        depth: usize,
        active: &mut Vec<ObjectRelationKey>,
        hit_cycle: &mut bool,
    ) -> Result<bool> {
        if depth >= self.limits.check_depth {
            return Err(Error::ResolutionTooComplex);
        }
        if active_contains(active, &object.type_name, &object.id, relation) {
            *hit_cycle = true;
            return Ok(false);
        }

        let memo_lookup: &dyn DepthMemoRef = &(
            object.type_name.as_str(),
            object.id.as_str(),
            relation,
            depth,
        );
        if let Some(&cached) = self.check_memo.borrow().get(memo_lookup) {
            return Ok(cached);
        }

        let Some(definition) = self.engine.relation_definition(&object.type_name, relation) else {
            return Ok(false);
        };

        // A userset subject on the object itself holds any relation its
        // userset relation positively implies (without a `Difference` guard).
        // `document:1#editor` is a viewer of document:1 when
        // `viewer: ... or editor ...`, without a tuple. Reflexive identity
        // (`subject_relation == relation`) always holds per OpenFGA semantics.
        if let Some(subject_relation) = &subject.relation
            && subject.type_name() == object.type_name
            && subject.id() == object.id
        {
            let mut visiting = HashSet::new();
            if self.userset_implies(&object.type_name, subject_relation, relation, &mut visiting) {
                self.check_memo.borrow_mut().insert(
                    DepthMemoKey::new(&object.type_name, &object.id, relation, depth),
                    true,
                );
                return Ok(true);
            }
        }

        // A userset grant resolved inline is a step in the reference
        // implementation: at the last step a userset grant makes the whole
        // resolution fail, even when another branch would allow it.
        if depth >= self.limits.inline_depth && self.has_inline_userset_grant(object, relation) {
            return Err(Error::ResolutionTooComplex);
        }

        let recursive = self
            .engine
            .info(&object.type_name, relation)
            .is_some_and(|info| info.recursive);
        let mut sub_hit_cycle = false;
        let result = self.eval(
            &definition.rewrite,
            subject,
            object,
            relation,
            recursive,
            depth,
            active,
            true,
            &mut sub_hit_cycle,
        )?;
        if sub_hit_cycle {
            *hit_cycle = true;
        } else {
            self.check_memo.borrow_mut().insert(
                DepthMemoKey::new(&object.type_name, &object.id, relation, depth),
                result,
            );
        }
        Ok(result)
    }

    #[allow(clippy::too_many_arguments)]
    fn eval(
        &self,
        rewrite: &Rewrite,
        subject: &Subject,
        object: &Object,
        relation: &str,
        recursive: bool,
        depth: usize,
        active: &mut Vec<ObjectRelationKey>,
        allow_extend: bool,
        hit_cycle: &mut bool,
    ) -> Result<bool> {
        match rewrite {
            Rewrite::This => self.direct(subject, object, relation, depth, active, hit_cycle),
            Rewrite::Computed { relation: computed } => {
                self.check_at(subject, computed, object, depth, active, hit_cycle)
            }
            Rewrite::TupleToUserset { tupleset, computed } => {
                let tuples = self.tuples_for_object(object, tupleset);
                let next_depth = if allow_extend && recursive {
                    depth + 1
                } else {
                    depth
                };
                // Separate cycle tracking from depth counting: even when
                // `allow_extend` is false (inside `Difference::subtract`),
                // recursive TTUs must still record the current node on `active`
                // so parent cycles terminate immediately.
                if recursive {
                    active.push(ObjectRelationKey::new(
                        object.type_name.as_str(),
                        object.id.as_str(),
                        relation,
                    ));
                }
                let mut outcome = Ok(false);
                for tuple in tuples {
                    if tuple.subject.is_userset() || tuple.subject.is_wildcard() {
                        continue;
                    }
                    match self.check_at(
                        subject,
                        computed,
                        &tuple.subject.object,
                        next_depth,
                        active,
                        hit_cycle,
                    ) {
                        Ok(true) => {
                            outcome = Ok(true);
                            break;
                        }
                        Ok(false) => {}
                        Err(error) => {
                            outcome = Err(error);
                            break;
                        }
                    }
                }
                if recursive {
                    active.pop();
                }
                outcome
            }
            Rewrite::Union { children } => {
                for child in children {
                    if self.eval(
                        child,
                        subject,
                        object,
                        relation,
                        recursive,
                        depth,
                        active,
                        allow_extend,
                        hit_cycle,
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
                        recursive,
                        depth,
                        active,
                        allow_extend,
                        hit_cycle,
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
                    recursive,
                    depth,
                    active,
                    allow_extend,
                    hit_cycle,
                )? {
                    return Ok(false);
                }
                // Exclusions never add a resolution step of their own.
                let excluded = self.eval(
                    subtract, subject, object, relation, recursive, depth, active, false, hit_cycle,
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
        depth: usize,
        active: &mut Vec<ObjectRelationKey>,
        hit_cycle: &mut bool,
    ) -> Result<bool> {
        let tuples = self.tuples_for_object(object, relation);

        // Pass 1: evaluate direct and wildcard matches before recursing into
        // userset tuples so tuple order cannot turn Ok(true) into Err(2002).
        for tuple in &tuples {
            if tuple.subject == *subject {
                if self.count_terminal_userset
                    && tuple.subject.is_userset()
                    && depth + 1 >= self.limits.check_depth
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
        }

        // Pass 2: recurse into userset tuples.
        for tuple in &tuples {
            let Some(target_relation) = &tuple.subject.relation else {
                continue;
            };
            let target = Object::new(tuple.subject.type_name(), tuple.subject.id());
            let compatible = self
                .engine
                .info(&target.type_name, target_relation)
                .is_none_or(|info| info.closure_compatible);
            let next_depth = if compatible { depth } else { depth + 1 };
            if !compatible {
                active.push(ObjectRelationKey::new(
                    object.type_name.as_str(),
                    object.id.as_str(),
                    relation,
                ));
            }
            let step = self.check_at(
                subject,
                target_relation,
                &target,
                next_depth,
                active,
                hit_cycle,
            );
            if !compatible {
                active.pop();
            }
            if step? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Whether holding `subject_relation` as a userset on an object positively
    /// implies `target_relation` on the same object without inspecting tuples.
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
            // does not inherit through a parent link either, and `Difference`
            // must evaluate stored/contextual tuples so exclusions are
            // respected.
            Rewrite::This | Rewrite::TupleToUserset { .. } | Rewrite::Difference { .. } => false,
            Rewrite::Union { children } => children.iter().any(|child| {
                self.userset_rewrite_implies(type_name, subject_relation, child, visiting)
            }),
            Rewrite::Intersection { children } => children.iter().all(|child| {
                self.userset_rewrite_implies(type_name, subject_relation, child, visiting)
            }),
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
        let Some(context_map) = &self.context_by_object else {
            return tuples;
        };
        let lookup: &dyn ObjectRelationRef =
            &(object.type_name.as_str(), object.id.as_str(), relation);
        let Some(ctx_tuples) = context_map.get(lookup) else {
            return tuples;
        };
        if tuples.is_empty() {
            return ctx_tuples.clone();
        }
        if tuples.len() <= 16 {
            for tuple in ctx_tuples {
                if !tuples.contains(tuple) {
                    tuples.push(tuple.clone());
                }
            }
        } else {
            let existing: HashSet<Tuple> = tuples.iter().cloned().collect();
            for tuple in ctx_tuples {
                if !existing.contains(tuple) {
                    tuples.push(tuple.clone());
                }
            }
        }
        tuples
    }

    pub(super) fn list_objects(
        &self,
        subject: &Subject,
        relation: &str,
        object_type: &str,
        after: Option<&str>,
    ) -> Result<Vec<String>> {
        if self
            .engine
            .compiled()
            .type_definition(object_type)
            .is_none()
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
            if self.check(subject, relation, &object)? {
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
                .compiled()
                .subject_types()
                .iter()
                .map(|type_name| SubjectFilter {
                    type_name: type_name.clone(),
                    relation: None,
                })
                .collect()
        } else {
            filters.to_vec()
        };

        let mut accessible: Vec<Subject> = Vec::new();
        let mut seen: HashSet<Subject> = HashSet::new();
        let mut terminal_types = BTreeSet::new();

        let userset_resolver = Self {
            engine: self.engine,
            context: self.context,
            context_by_object: self.context_by_object.clone(),
            limits: self.limits,
            count_terminal_userset: true,
            frames: Cell::new(0),
            check_memo_subject: RefCell::new(None),
            check_memo: RefCell::new(HashMap::new()),
        };
        let reachable = self.engine.reachable_relations(&object.type_name, relation);

        for filter in &filters {
            if let Some(subject_relation) = &filter.relation {
                // A userset form the relation can never grant lists nothing,
                // however deep the tuple graph is.
                if !reachable.is_some_and(|set| {
                    set.contains(&(filter.type_name.clone(), subject_relation.clone()))
                }) {
                    continue;
                }
                let mut ids = self.ids_of_type(&filter.type_name);
                if filter.type_name == object.type_name {
                    ids.push(object.id.clone());
                }
                ids.sort();
                ids.dedup();

                for id in ids {
                    let candidate = Subject::userset(&filter.type_name, &id, subject_relation);
                    if seen.contains(&candidate) {
                        continue;
                    }
                    if userset_resolver.check(&candidate, relation, object)?
                        && seen.insert(candidate.clone())
                    {
                        accessible.push(candidate);
                    }
                }
            } else {
                terminal_types.insert(filter.type_name.clone());
            }
        }

        for type_name in terminal_types {
            if !self
                .engine
                .relation_may_yield_type(&object.type_name, relation, &type_name)
            {
                continue;
            }
            let mut active = Vec::new();
            let mut hit_cycle = false;
            let mut memo = HashMap::new();
            let set = self.eval_subject_set_relation(
                object,
                relation,
                &type_name,
                0,
                &mut active,
                &mut hit_cycle,
                &mut memo,
            )?;

            if set.wildcard {
                let wildcard = Subject::new(&type_name, "*");
                if seen.insert(wildcard.clone()) {
                    accessible.push(wildcard);
                }
            }
            for user in set.users {
                if seen.insert(user.clone()) {
                    accessible.push(user);
                }
            }
        }

        accessible.sort_by(cmp_subject_order);
        if let Some(after) = after {
            accessible.retain(|subject| after_subject_cursor(subject, after));
        }
        Ok(accessible)
    }

    // ------------------------------------------------------------------
    // Concrete subject-set evaluation (`list_subjects`)
    // ------------------------------------------------------------------

    #[allow(clippy::too_many_arguments)]
    fn eval_subject_set_relation(
        &self,
        object: &Object,
        relation: &str,
        type_name: &str,
        depth: usize,
        active: &mut Vec<ObjectRelationKey>,
        hit_cycle: &mut bool,
        memo: &mut HashMap<DepthMemoKey, SubjectSet>,
    ) -> Result<SubjectSet> {
        let frames = self.frames.get();
        if frames >= MAX_CHECK_FRAMES {
            return Err(Error::ResolutionTooComplex);
        }
        if depth >= self.limits.check_depth {
            return Err(Error::ResolutionTooComplex);
        }
        if active_contains(active, &object.type_name, &object.id, relation) {
            *hit_cycle = true;
            return Ok(SubjectSet::empty());
        }

        let memo_lookup: &dyn DepthMemoRef = &(
            object.type_name.as_str(),
            object.id.as_str(),
            relation,
            depth,
        );
        if let Some(cached) = memo.get(memo_lookup) {
            return Ok(cached.clone());
        }

        let Some(definition) = self.engine.relation_definition(&object.type_name, relation) else {
            return Ok(SubjectSet::empty());
        };

        self.frames.set(frames + 1);
        active.push(ObjectRelationKey::new(
            object.type_name.as_str(),
            object.id.as_str(),
            relation,
        ));
        let mut sub_hit_cycle = false;
        let result = self.eval_subject_set_rewrite(
            &definition.rewrite,
            object,
            relation,
            type_name,
            depth,
            true,
            active,
            &mut sub_hit_cycle,
            memo,
        );
        active.pop();
        self.frames.set(frames);

        let set = result?;
        if sub_hit_cycle {
            *hit_cycle = true;
        } else {
            memo.insert(
                DepthMemoKey::new(&object.type_name, &object.id, relation, depth),
                set.clone(),
            );
        }
        Ok(set)
    }

    #[allow(clippy::too_many_arguments)]
    fn eval_subject_set_rewrite(
        &self,
        rewrite: &Rewrite,
        object: &Object,
        relation: &str,
        type_name: &str,
        depth: usize,
        allow_extend: bool,
        active: &mut Vec<ObjectRelationKey>,
        hit_cycle: &mut bool,
        memo: &mut HashMap<DepthMemoKey, SubjectSet>,
    ) -> Result<SubjectSet> {
        if depth >= self.limits.check_depth {
            return Err(Error::ResolutionTooComplex);
        }
        match rewrite {
            Rewrite::This => {
                let mut acc: Option<SubjectSet> = None;
                for tuple in self.tuples_for_object(object, relation) {
                    let piece = if tuple.subject.is_wildcard() {
                        if tuple.subject.type_name() == type_name {
                            Some(SubjectSet::wildcard())
                        } else {
                            None
                        }
                    } else if let Some(term_relation) = &tuple.subject.relation {
                        if self.engine.relation_may_yield_type(
                            tuple.subject.type_name(),
                            term_relation,
                            type_name,
                        ) {
                            let next_depth = if allow_extend { depth + 1 } else { depth };
                            Some(self.eval_subject_set_relation(
                                &tuple.subject.object,
                                term_relation,
                                type_name,
                                next_depth,
                                active,
                                hit_cycle,
                                memo,
                            )?)
                        } else {
                            None
                        }
                    } else if tuple.subject.type_name() == type_name {
                        Some(SubjectSet::single(tuple.subject))
                    } else {
                        None
                    };
                    if let Some(piece) = piece {
                        acc = Some(match acc {
                            Some(current) => current.union(piece),
                            None => piece,
                        });
                    }
                }
                Ok(acc.unwrap_or_else(SubjectSet::empty))
            }
            Rewrite::Computed { relation: computed } => self.eval_subject_set_relation(
                object, computed, type_name, depth, active, hit_cycle, memo,
            ),
            Rewrite::TupleToUserset { tupleset, computed } => {
                let mut acc: Option<SubjectSet> = None;
                let next_depth = if allow_extend { depth + 1 } else { depth };
                for tuple in self.tuples_for_object(object, tupleset) {
                    if tuple.subject.is_userset() || tuple.subject.is_wildcard() {
                        continue;
                    }
                    if !self.engine.relation_may_yield_type(
                        tuple.subject.type_name(),
                        computed,
                        type_name,
                    ) {
                        continue;
                    }
                    let piece = self.eval_subject_set_relation(
                        &tuple.subject.object,
                        computed,
                        type_name,
                        next_depth,
                        active,
                        hit_cycle,
                        memo,
                    )?;
                    acc = Some(match acc {
                        Some(current) => current.union(piece),
                        None => piece,
                    });
                }
                Ok(acc.unwrap_or_else(SubjectSet::empty))
            }
            Rewrite::Union { children } => {
                let mut acc: Option<SubjectSet> = None;
                for child in children {
                    let piece = self.eval_subject_set_rewrite(
                        child,
                        object,
                        relation,
                        type_name,
                        depth,
                        allow_extend,
                        active,
                        hit_cycle,
                        memo,
                    )?;
                    acc = Some(match acc {
                        Some(current) => current.union(piece),
                        None => piece,
                    });
                }
                Ok(acc.unwrap_or_else(SubjectSet::empty))
            }
            Rewrite::Intersection { children } => {
                let mut iter = children.iter();
                let Some(first) = iter.next() else {
                    return Ok(SubjectSet::empty());
                };
                let mut acc = self.eval_subject_set_rewrite(
                    first,
                    object,
                    relation,
                    type_name,
                    depth,
                    allow_extend,
                    active,
                    hit_cycle,
                    memo,
                )?;
                for child in iter {
                    if acc.is_empty_concrete() {
                        return Ok(SubjectSet::empty());
                    }
                    let piece = self.eval_subject_set_rewrite(
                        child,
                        object,
                        relation,
                        type_name,
                        depth,
                        allow_extend,
                        active,
                        hit_cycle,
                        memo,
                    )?;
                    acc = acc.intersection(piece);
                }
                Ok(acc)
            }
            Rewrite::Difference { base, subtract } => {
                let base_set = self.eval_subject_set_rewrite(
                    base,
                    object,
                    relation,
                    type_name,
                    depth,
                    allow_extend,
                    active,
                    hit_cycle,
                    memo,
                )?;
                if base_set.is_empty_concrete() {
                    return Ok(SubjectSet::empty());
                }
                let subtract_set = self.eval_subject_set_rewrite(
                    subtract, object, relation, type_name, depth, false, active, hit_cycle, memo,
                )?;
                Ok(base_set.difference(subtract_set))
            }
        }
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
                    .filter(|tuple| !tuple.subject.is_userset() && !tuple.subject.is_wildcard())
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

    // ------------------------------------------------------------------
    // Trace / explain
    // ------------------------------------------------------------------

    pub(super) fn trace_root(
        &self,
        subject: &Subject,
        relation: &str,
        object: &Object,
        max_nodes: usize,
    ) -> (TraceNode, bool) {
        self.reset_memo_for_subject(subject);
        let mut budget = TraceBudget::new(max_nodes);
        budget.try_take();
        let mut active = Vec::new();
        let root = self.trace_relation(
            subject,
            relation,
            object,
            "userset",
            0,
            &mut active,
            0,
            &mut budget,
        );
        (root, budget.truncated)
    }

    #[allow(clippy::too_many_arguments)]
    fn trace_relation(
        &self,
        subject: &Subject,
        relation: &str,
        object: &Object,
        node_type: &str,
        depth: usize,
        active: &mut Vec<ObjectRelationKey>,
        frames: usize,
        budget: &mut TraceBudget,
    ) -> TraceNode {
        if frames >= MAX_CHECK_FRAMES || depth >= self.limits.check_depth {
            return TraceNode::new("limit", format!("{object}#{relation}"), false);
        }
        if active_contains(active, &object.type_name, &object.id, relation) {
            return TraceNode::new("cycle", format!("{object}#{relation}"), false);
        }
        let Some(definition) = self.engine.relation_definition(&object.type_name, relation) else {
            return TraceNode::new("sentinel", format!("{object}#{relation}"), false);
        };

        let mut hit_cycle = false;
        let result = self
            .check_at(subject, relation, object, depth, active, &mut hit_cycle)
            .unwrap_or(false);
        let mut node = TraceNode::new(node_type, format!("{object}#{relation}"), result);

        let recursive = self
            .engine
            .info(&object.type_name, relation)
            .is_some_and(|info| info.recursive);
        active.push(ObjectRelationKey::new(
            object.type_name.as_str(),
            object.id.as_str(),
            relation,
        ));

        match &definition.rewrite {
            Rewrite::Union { children } | Rewrite::Intersection { children } => {
                for child in children {
                    if !budget.try_take() {
                        break;
                    }
                    node.children.push(self.trace_rewrite(
                        subject,
                        child,
                        relation,
                        object,
                        recursive,
                        depth,
                        active,
                        true,
                        frames + 1,
                        budget,
                    ));
                }
            }
            Rewrite::Difference { base, subtract } => {
                if budget.try_take() {
                    node.children.push(self.trace_rewrite(
                        subject,
                        base,
                        relation,
                        object,
                        recursive,
                        depth,
                        active,
                        true,
                        frames + 1,
                        budget,
                    ));
                }
                if budget.try_take() {
                    node.children.push(self.trace_rewrite(
                        subject,
                        subtract,
                        relation,
                        object,
                        recursive,
                        depth,
                        active,
                        false,
                        frames + 1,
                        budget,
                    ));
                }
            }
            Rewrite::This => {
                self.trace_direct_into(
                    &mut node, subject, object, relation, depth, active, frames, budget,
                );
                // Keep authoritative result (e.g. userset self-identity).
                node.result = result;
            }
            Rewrite::Computed { relation: computed } => {
                if budget.try_take() {
                    node.children.push(self.trace_relation(
                        subject,
                        computed,
                        object,
                        "computed",
                        depth,
                        active,
                        frames + 1,
                        budget,
                    ));
                }
            }
            Rewrite::TupleToUserset { .. } => {
                if budget.try_take() {
                    node.children.push(self.trace_rewrite(
                        subject,
                        &definition.rewrite,
                        relation,
                        object,
                        recursive,
                        depth,
                        active,
                        true,
                        frames + 1,
                        budget,
                    ));
                }
            }
        }

        active.pop();
        node
    }

    #[allow(clippy::too_many_arguments)]
    fn trace_rewrite(
        &self,
        subject: &Subject,
        rewrite: &Rewrite,
        relation: &str,
        object: &Object,
        recursive: bool,
        depth: usize,
        active: &mut Vec<ObjectRelationKey>,
        allow_extend: bool,
        frames: usize,
        budget: &mut TraceBudget,
    ) -> TraceNode {
        if frames >= MAX_CHECK_FRAMES || depth >= self.limits.check_depth {
            return TraceNode::new("limit", format!("{object}#{relation}"), false);
        }
        match rewrite {
            Rewrite::Computed { relation: computed } => self.trace_relation(
                subject,
                computed,
                object,
                "computed",
                depth,
                active,
                frames + 1,
                budget,
            ),
            Rewrite::TupleToUserset { tupleset, computed } => {
                let mut hit_cycle = false;
                let result = self
                    .eval(
                        rewrite,
                        subject,
                        object,
                        relation,
                        recursive,
                        depth,
                        active,
                        allow_extend,
                        &mut hit_cycle,
                    )
                    .unwrap_or(false);
                let mut node = TraceNode::new(
                    "tuple_to_userset",
                    format!("{computed} from {tupleset}"),
                    result,
                );
                let next_depth = if allow_extend && recursive {
                    depth + 1
                } else {
                    depth
                };
                for tuple in self.tuples_for_object(object, tupleset) {
                    if tuple.subject.is_userset() || tuple.subject.is_wildcard() {
                        continue;
                    }
                    if !budget.try_take() {
                        break;
                    }
                    let child = self.trace_relation(
                        subject,
                        computed,
                        &tuple.subject.object,
                        "userset",
                        next_depth,
                        active,
                        frames + 1,
                        budget,
                    );
                    node.children.push(child);
                }
                node
            }
            Rewrite::This => {
                let mut node = TraceNode::new("direct", "direct grant", false);
                self.trace_direct_into(
                    &mut node, subject, object, relation, depth, active, frames, budget,
                );
                node
            }
            Rewrite::Union { children } | Rewrite::Intersection { children } => {
                let is_union = matches!(rewrite, Rewrite::Union { .. });
                let mut hit_cycle = false;
                let result = self
                    .eval(
                        rewrite,
                        subject,
                        object,
                        relation,
                        recursive,
                        depth,
                        active,
                        allow_extend,
                        &mut hit_cycle,
                    )
                    .unwrap_or(false);
                let mut node = TraceNode::new(
                    if is_union { "union" } else { "intersection" },
                    "combined",
                    result,
                );
                for child in children {
                    if !budget.try_take() {
                        break;
                    }
                    node.children.push(self.trace_rewrite(
                        subject,
                        child,
                        relation,
                        object,
                        recursive,
                        depth,
                        active,
                        allow_extend,
                        frames + 1,
                        budget,
                    ));
                }
                node
            }
            Rewrite::Difference { base, subtract } => {
                let mut hit_cycle = false;
                let result = self
                    .eval(
                        rewrite,
                        subject,
                        object,
                        relation,
                        recursive,
                        depth,
                        active,
                        allow_extend,
                        &mut hit_cycle,
                    )
                    .unwrap_or(false);
                let mut node = TraceNode::new("difference", "exclusion", result);
                if budget.try_take() {
                    node.children.push(self.trace_rewrite(
                        subject,
                        base,
                        relation,
                        object,
                        recursive,
                        depth,
                        active,
                        allow_extend,
                        frames + 1,
                        budget,
                    ));
                }
                if budget.try_take() {
                    node.children.push(self.trace_rewrite(
                        subject,
                        subtract,
                        relation,
                        object,
                        recursive,
                        depth,
                        active,
                        false,
                        frames + 1,
                        budget,
                    ));
                }
                node
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn trace_direct_into(
        &self,
        node: &mut TraceNode,
        subject: &Subject,
        object: &Object,
        relation: &str,
        depth: usize,
        active: &mut Vec<ObjectRelationKey>,
        frames: usize,
        budget: &mut TraceBudget,
    ) {
        let tuples = self.tuples_for_object(object, relation);
        for tuple in &tuples {
            let direct_match = tuple.subject == *subject;
            let wildcard_match = tuple.subject.is_wildcard()
                && tuple.subject.type_name() == subject.type_name()
                && !subject.is_wildcard()
                && !subject.is_userset();
            if direct_match || wildcard_match {
                node.result = true;
                node.evidence.push(trace_evidence(tuple));
            }
        }
        let mut tracing_children = true;
        for tuple in &tuples {
            if tuple.subject == *subject {
                continue;
            }
            let Some(target_relation) = &tuple.subject.relation else {
                continue;
            };
            let target = Object::new(tuple.subject.type_name(), tuple.subject.id());
            let compatible = self
                .engine
                .info(&target.type_name, target_relation)
                .is_none_or(|info| info.closure_compatible);
            let next_depth = if compatible { depth } else { depth + 1 };
            let mut hit_cycle = false;
            let userset_ok = self
                .check_at(
                    subject,
                    target_relation,
                    &target,
                    next_depth,
                    active,
                    &mut hit_cycle,
                )
                .unwrap_or(false);
            if userset_ok {
                node.result = true;
                node.evidence.push(trace_evidence(tuple));
            }
            if tracing_children {
                if budget.try_take() {
                    let child = self.trace_relation(
                        subject,
                        target_relation,
                        &target,
                        "userset",
                        next_depth,
                        active,
                        frames + 1,
                        budget,
                    );
                    node.children.push(child);
                } else {
                    tracing_children = false;
                }
            }
        }
    }
}

fn trace_evidence(tuple: &Tuple) -> TraceEvidence {
    TraceEvidence {
        subject_type: tuple.subject.type_name().to_string(),
        subject_id: tuple.subject.id().to_string(),
        relation: tuple.relation.clone(),
        object_type: tuple.object.type_name.clone(),
        object_id: tuple.object.id.clone(),
    }
}

fn active_contains(
    active: &[ObjectRelationKey],
    object_type: &str,
    object_id: &str,
    relation: &str,
) -> bool {
    active.iter().any(|entry| {
        entry.object_type == object_type
            && entry.object_id == object_id
            && entry.relation == relation
    })
}

/// Canonical `list_subjects` ordering: wildcards first, then canonical string
/// ascending.
fn cmp_subject_order(left: &Subject, right: &Subject) -> Ordering {
    right
        .is_wildcard()
        .cmp(&left.is_wildcard())
        .then_with(|| left.to_string_form().cmp(&right.to_string_form()))
}

fn after_subject_cursor(subject: &Subject, after: &str) -> bool {
    if after.is_empty() {
        return true;
    }
    if let Ok(cursor) = Subject::parse(after) {
        cmp_subject_order(subject, &cursor) == Ordering::Greater
    } else if after == "*" {
        !subject.is_wildcard()
    } else {
        !subject.is_wildcard() && subject.to_string_form().as_str() > after
    }
}
