mod analysis;
mod resolver;

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    error::{Error, Result},
    model::{Model, RelationDefinition, TypeDefinition},
    store::{MemoryStore, Tuple, TupleStore},
    types::{
        AccessibleObjectRow, AccessibleSubjectRow, CheckResult, Object, RelationshipTuple, Subject,
        Trace,
    },
};

use analysis::{Analysis, RelationInfo, TypeRelationKey, TypeRelationRef};
use resolver::{DepthMemoKey, Resolver};

#[derive(Default)]
pub struct CheckMemo {
    by_subject: HashMap<Subject, HashMap<DepthMemoKey, bool>>,
}

impl CheckMemo {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn clear(&mut self) {
        self.by_subject.clear();
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    pub check_depth: usize,
    pub inline_depth: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            check_depth: 26,
            inline_depth: 25,
        }
    }
}

impl Limits {
    pub const LIST: Self = Self {
        check_depth: 25,
        inline_depth: 24,
    };
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TraceEvidence {
    pub subject_type: String,
    pub subject_id: String,
    pub relation: String,
    pub object_type: String,
    pub object_id: String,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TraceNode {
    #[serde(rename = "type")]
    pub node_type: String,
    pub label: String,
    pub result: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<Self>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub evidence: Vec<TraceEvidence>,
}

impl TraceNode {
    fn new(node_type: impl Into<String>, label: impl Into<String>, result: bool) -> Self {
        Self {
            node_type: node_type.into(),
            label: label.into(),
            result,
            children: Vec::new(),
            evidence: Vec::new(),
        }
    }

    fn count(&self) -> usize {
        1 + self.children.iter().map(Self::count).sum::<usize>()
    }
}
#[derive(Clone, Debug)]
pub struct CompiledModel {
    model: Arc<Model>,
    analysis: Arc<Analysis>,
    type_index: HashMap<String, usize>,
    relation_index: HashMap<TypeRelationKey, (usize, usize)>,
    subject_types: Vec<String>,
}

impl CompiledModel {
    pub fn new(model: Model) -> Result<Self> {
        Self::from_arc(Arc::new(model))
    }
    pub fn from_arc(model: Arc<Model>) -> Result<Self> {
        model.validate()?;
        let analysis = Arc::new(Analysis::build(&model));
        let mut type_index = HashMap::with_capacity(model.types.len());
        let mut relation_index = HashMap::new();
        for (type_idx, definition) in model.types.iter().enumerate() {
            type_index.insert(definition.name.clone(), type_idx);
            for (rel_idx, relation) in definition.relations.iter().enumerate() {
                relation_index.insert(
                    TypeRelationKey::new(definition.name.clone(), relation.name.clone()),
                    (type_idx, rel_idx),
                );
            }
        }
        let subject_types = model.subject_types();
        Ok(Self {
            model,
            analysis,
            type_index,
            relation_index,
            subject_types,
        })
    }
    pub fn parse(input: &str) -> Result<Self> {
        Self::new(Model::parse(input)?)
    }

    pub fn model(&self) -> &Model {
        self.model.as_ref()
    }

    pub fn model_arc(&self) -> &Arc<Model> {
        &self.model
    }

    pub fn type_definition(&self, name: &str) -> Option<&TypeDefinition> {
        let &idx = self.type_index.get(name)?;
        self.model.types.get(idx)
    }

    pub fn relation(&self, type_name: &str, relation: &str) -> Option<&RelationDefinition> {
        let key: &dyn TypeRelationRef = &(type_name, relation);
        let &(type_idx, rel_idx) = self.relation_index.get(key)?;
        self.model.types.get(type_idx)?.relations.get(rel_idx)
    }
    pub fn relation_may_yield_type(&self, type_name: &str, relation: &str, wanted: &str) -> bool {
        self.analysis
            .relation_may_yield_type(type_name, relation, wanted)
    }

    fn info(&self, type_name: &str, relation: &str) -> Option<&RelationInfo> {
        self.analysis.get(type_name, relation)
    }

    pub(crate) fn reachable_relations(
        &self,
        type_name: &str,
        relation: &str,
    ) -> Option<&HashSet<(String, String)>> {
        self.analysis.reachable_relations(type_name, relation)
    }

    pub(crate) fn subject_types(&self) -> &[String] {
        &self.subject_types
    }
    pub(crate) fn allows_tuple(&self, tuple: &Tuple) -> bool {
        let Some(definition) = self.relation(&tuple.object.type_name, &tuple.relation) else {
            return false;
        };
        definition.direct_types.iter().any(|direct| {
            if direct.type_name != tuple.subject.type_name() {
                return false;
            }
            if tuple.subject.is_wildcard() {
                direct.wildcard && direct.relation.is_none()
            } else if let Some(subject_rel) = &tuple.subject.relation {
                !direct.wildcard && direct.relation.as_deref() == Some(subject_rel.as_str())
            } else {
                !direct.wildcard && direct.relation.is_none()
            }
        })
    }
}
pub struct Engine {
    compiled: Arc<CompiledModel>,
    store: Arc<dyn TupleStore>,
}

impl Engine {
    pub fn new(model: Model, store: impl TupleStore + 'static) -> Result<Self> {
        Self::with_store(model, Arc::new(store))
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "authz.build",
            skip_all,
            fields(types = model.types.len())
        )
    )]
    pub fn with_store(model: Model, store: Arc<dyn TupleStore>) -> Result<Self> {
        let compiled = Arc::new(CompiledModel::new(model)?);
        Ok(Self::with_compiled_store(compiled, store))
    }
    pub fn with_compiled(compiled: Arc<CompiledModel>, store: impl TupleStore + 'static) -> Self {
        Self::with_compiled_store(compiled, Arc::new(store))
    }
    pub fn with_compiled_store(compiled: Arc<CompiledModel>, store: Arc<dyn TupleStore>) -> Self {
        Self { compiled, store }
    }

    pub fn from_memory(model: Model, store: MemoryStore) -> Result<Self> {
        Self::new(model, store)
    }

    pub fn compiled(&self) -> &Arc<CompiledModel> {
        &self.compiled
    }

    pub fn model(&self) -> &Model {
        self.compiled.model()
    }

    pub fn store(&self) -> &dyn TupleStore {
        self.store.as_ref()
    }
    pub fn check(&self, subject: &Subject, relation: &str, object: &Object) -> Result<bool> {
        self.check_with_tuples(subject, relation, object, &[])
    }
    pub fn check_with_tuples(
        &self,
        subject: &Subject,
        relation: &str,
        object: &Object,
        contextual: &[RelationshipTuple],
    ) -> Result<bool> {
        self.check_with_tuples_and_limits(subject, relation, object, contextual, Limits::default())
    }
    pub fn check_with_limits(
        &self,
        subject: &Subject,
        relation: &str,
        object: &Object,
        limits: Limits,
    ) -> Result<bool> {
        self.check_with_tuples_and_limits(subject, relation, object, &[], limits)
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "authz.check",
            level = "trace",
            skip_all,
            fields(
                relation = %relation,
                object_type = %object.type_name,
                object_id = %object.id,
                contextual_tuples = contextual.len(),
                check_depth = limits.check_depth
            )
        )
    )]
    pub fn check_with_tuples_and_limits(
        &self,
        subject: &Subject,
        relation: &str,
        object: &Object,
        contextual: &[RelationshipTuple],
        limits: Limits,
    ) -> Result<bool> {
        let context = self.parse_context(contextual)?;
        let resolver = Resolver::new(self, &context, limits);
        resolver.check(subject, relation, object)
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "authz.check",
            level = "trace",
            skip_all,
            fields(
                relation = %relation,
                object_type = %object.type_name,
                object_id = %object.id
            )
        )
    )]
    pub fn check_with_memo(
        &self,
        subject: &Subject,
        relation: &str,
        object: &Object,
        memo: &mut CheckMemo,
    ) -> Result<bool> {
        let resolver = Resolver::new(self, &[], Limits::default());
        let subject_memo = if let Some(existing) = memo.by_subject.get_mut(subject) {
            existing
        } else {
            memo.by_subject.entry(subject.clone()).or_default()
        };
        resolver.check_with_external_memo(subject, relation, object, subject_memo)
    }
    pub fn check_result(
        &self,
        subject: &Subject,
        relation: &str,
        object: &Object,
    ) -> Result<CheckResult> {
        Ok(CheckResult {
            allowed: self.check(subject, relation, object)?,
        })
    }
    pub fn list_objects(
        &self,
        subject: &Subject,
        relation: &str,
        object_type: &str,
    ) -> Result<Vec<String>> {
        self.list_objects_with_tuples(subject, relation, object_type, &[])
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "authz.list_objects",
            skip_all,
            fields(
                relation = %relation,
                object_type = %object_type,
                contextual_tuples = contextual.len()
            )
        )
    )]
    pub fn list_objects_with_tuples(
        &self,
        subject: &Subject,
        relation: &str,
        object_type: &str,
        contextual: &[RelationshipTuple],
    ) -> Result<Vec<String>> {
        let context = self.parse_context(contextual)?;
        let resolver = Resolver::new(self, &context, Limits::LIST);
        resolver.list_objects(subject, relation, object_type, None)
    }
    pub fn list_objects_page(
        &self,
        subject: &Subject,
        relation: &str,
        object_type: &str,
        limit: Option<usize>,
        after: Option<&str>,
    ) -> Result<Vec<AccessibleObjectRow>> {
        self.list_objects_page_with_tuples(subject, relation, object_type, limit, after, &[])
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "authz.list_objects",
            skip_all,
            fields(
                relation = %relation,
                object_type = %object_type,
                limit = ?limit,
                after = ?after,
                contextual_tuples = contextual.len()
            )
        )
    )]
    pub fn list_objects_page_with_tuples(
        &self,
        subject: &Subject,
        relation: &str,
        object_type: &str,
        limit: Option<usize>,
        after: Option<&str>,
        contextual: &[RelationshipTuple],
    ) -> Result<Vec<AccessibleObjectRow>> {
        let context = self.parse_context(contextual)?;
        if limit == Some(0) {
            return Ok(Vec::new());
        }
        let resolver = Resolver::new(self, &context, Limits::LIST);
        let all = resolver.list_objects(subject, relation, object_type, after)?;
        Ok(paginate_objects(&all, limit))
    }
    pub fn list_subjects(
        &self,
        object: &Object,
        relation: &str,
        filters: &[String],
    ) -> Result<Vec<Subject>> {
        self.list_subjects_with_tuples(object, relation, filters, &[])
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "authz.list_subjects",
            skip_all,
            fields(
                relation = %relation,
                object_type = %object.type_name,
                object_id = %object.id,
                filters = filters.len(),
                contextual_tuples = contextual.len()
            )
        )
    )]
    pub fn list_subjects_with_tuples(
        &self,
        object: &Object,
        relation: &str,
        filters: &[String],
        contextual: &[RelationshipTuple],
    ) -> Result<Vec<Subject>> {
        let context = self.parse_context(contextual)?;
        let filters = parse_filters(filters)?;
        let resolver = Resolver::new(self, &context, Limits::LIST);
        resolver.list_subjects(object, relation, &filters, None)
    }

    pub fn list_subjects_page(
        &self,
        object: &Object,
        relation: &str,
        filters: &[String],
        limit: Option<usize>,
        after: Option<&str>,
    ) -> Result<Vec<AccessibleSubjectRow>> {
        self.list_subjects_page_with_tuples(object, relation, filters, limit, after, &[])
    }

    #[cfg_attr(
        not(target_arch = "wasm32"),
        tracing::instrument(
            name = "authz.list_subjects",
            skip_all,
            fields(
                relation = %relation,
                object_type = %object.type_name,
                object_id = %object.id,
                filters = filters.len(),
                limit = ?limit,
                after = ?after,
                contextual_tuples = contextual.len()
            )
        )
    )]
    pub fn list_subjects_page_with_tuples(
        &self,
        object: &Object,
        relation: &str,
        filters: &[String],
        limit: Option<usize>,
        after: Option<&str>,
        contextual: &[RelationshipTuple],
    ) -> Result<Vec<AccessibleSubjectRow>> {
        let context = self.parse_context(contextual)?;
        let filters = parse_filters(filters)?;
        if limit == Some(0) {
            return Ok(Vec::new());
        }
        let resolver = Resolver::new(self, &context, Limits::LIST);
        let all = resolver.list_subjects(object, relation, &filters, after)?;
        Ok(paginate_subjects(&all, limit))
    }
    pub fn explain(
        &self,
        subject: &Subject,
        relation: &str,
        object: &Object,
        max_nodes: Option<usize>,
    ) -> Result<Trace> {
        self.explain_with_tuples(subject, relation, object, max_nodes, &[])
    }

    pub fn explain_with_tuples(
        &self,
        subject: &Subject,
        relation: &str,
        object: &Object,
        max_nodes: Option<usize>,
        contextual: &[RelationshipTuple],
    ) -> Result<Trace> {
        let context = self.parse_context(contextual)?;
        let resolver = Resolver::new(self, &context, Limits::default());
        let allowed = resolver.check(subject, relation, object)?;
        let (root, truncated) =
            resolver.trace_root(subject, relation, object, max_nodes.unwrap_or(100).max(1));
        let mut trace = Trace {
            object: object.to_string(),
            relation: relation.to_string(),
            subject: subject.to_string(),
            result: allowed,
            root,
            node_count: 0,
            truncated,
        };
        trace.node_count = trace.root.count();
        Ok(trace)
    }
    pub fn expand(
        &self,
        object: &Object,
        relation: &str,
        subject_type: Option<&str>,
        max_leaf: Option<usize>,
    ) -> Result<Value> {
        let context = Vec::new();
        let resolver = Resolver::new(self, &context, Limits::default());
        Ok(resolver.expand(object, relation, subject_type, max_leaf))
    }
    fn parse_context(&self, contextual: &[RelationshipTuple]) -> Result<Vec<Tuple>> {
        if contextual.is_empty() {
            return Ok(Vec::new());
        }
        let mut parsed = Vec::with_capacity(contextual.len());
        for raw in contextual {
            let tuple = Tuple::from_wire(raw)?;
            if !self.compiled.allows_tuple(&tuple) {
                return Err(Error::invalid_input(format!(
                    "contextual tuple `{} {} {}` is not allowed by model direct types",
                    tuple.subject, tuple.relation, tuple.object
                )));
            }
            parsed.push(tuple);
        }
        Ok(parsed)
    }

    fn info(&self, type_name: &str, relation: &str) -> Option<&RelationInfo> {
        self.compiled.info(type_name, relation)
    }

    fn relation_definition(&self, type_name: &str, relation: &str) -> Option<&RelationDefinition> {
        self.compiled.relation(type_name, relation)
    }

    fn relation_may_yield_type(&self, type_name: &str, relation: &str, wanted: &str) -> bool {
        self.compiled
            .relation_may_yield_type(type_name, relation, wanted)
    }

    fn reachable_relations(
        &self,
        type_name: &str,
        relation: &str,
    ) -> Option<&HashSet<(String, String)>> {
        self.compiled.reachable_relations(type_name, relation)
    }
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SubjectFilter {
    pub type_name: String,
    pub relation: Option<String>,
}

fn parse_filters(filters: &[String]) -> Result<Vec<SubjectFilter>> {
    filters
        .iter()
        .map(|filter| {
            let (type_name, relation) = match filter.split_once('#') {
                Some((type_name, relation)) if !relation.is_empty() && !relation.contains('#') => {
                    (type_name, Some(relation.to_string()))
                }
                Some((_, relation)) if relation.contains('#') => {
                    return Err(Error::invalid_input(format!(
                        "subject filter `{filter}` must not contain multiple `#` separators"
                    )));
                }
                Some(_) => {
                    return Err(Error::invalid_input(format!(
                        "subject filter `{filter}` has an empty relation"
                    )));
                }
                None => (filter.as_str(), None),
            };
            if type_name.is_empty() {
                return Err(Error::invalid_input("empty subject filter"));
            }
            Ok(SubjectFilter {
                type_name: type_name.to_string(),
                relation,
            })
        })
        .collect()
}

fn paginate_objects(all: &[String], limit: Option<usize>) -> Vec<AccessibleObjectRow> {
    if limit == Some(0) {
        return Vec::new();
    }
    let (page, has_more) = match limit {
        Some(limit) if all.len() > limit => (&all[..limit], true),
        _ => (all, false),
    };
    let cursor = if has_more { page.last().cloned() } else { None };
    page.iter()
        .map(|object_id| AccessibleObjectRow {
            object_id: object_id.clone(),
            next_cursor: cursor.clone(),
        })
        .collect()
}

fn paginate_subjects(all: &[Subject], limit: Option<usize>) -> Vec<AccessibleSubjectRow> {
    if limit == Some(0) {
        return Vec::new();
    }
    let (page, has_more) = match limit {
        Some(limit) if all.len() > limit => (&all[..limit], true),
        _ => (all, false),
    };
    let cursor = if has_more {
        page.last().map(Subject::to_string_form)
    } else {
        None
    };
    page.iter()
        .map(|subject| AccessibleSubjectRow {
            subject_id: subject.to_string_form(),
            next_cursor: cursor.clone(),
        })
        .collect()
}
pub struct Checker<'a> {
    engine: &'a Engine,
}

impl<'a> Checker<'a> {
    pub fn new(engine: &'a Engine) -> Self {
        Self { engine }
    }

    pub fn check(&self, subject: &Subject, relation: &str, resource: &Object) -> Result<bool> {
        self.engine.check(subject, relation, resource)
    }
    pub fn check_object(
        &self,
        subject: &Object,
        relation: &str,
        resource: &Object,
    ) -> Result<bool> {
        self.engine
            .check(&Subject::object(subject.clone()), relation, resource)
    }

    pub fn check_with_tuples(
        &self,
        subject: &Subject,
        relation: &str,
        resource: &Object,
        contextual: &[RelationshipTuple],
    ) -> Result<bool> {
        self.engine
            .check_with_tuples(subject, relation, resource, contextual)
    }

    pub fn sql(&self) -> crate::SqlApi<'a> {
        self.engine.sql()
    }

    pub fn engine(&self) -> &'a Engine {
        self.engine
    }
}

impl Engine {
    pub fn checker(&self) -> Checker<'_> {
        Checker::new(self)
    }
}
pub fn engine_from_json(model_json: &str, tuples_json: &str) -> Result<Engine> {
    let model = Model::from_json(model_json)?;
    let tuples: Vec<RelationshipTuple> = serde_json::from_str(tuples_json)?;
    let store = MemoryStore::from_wire(tuples)?;
    Engine::from_memory(model, store)
}
