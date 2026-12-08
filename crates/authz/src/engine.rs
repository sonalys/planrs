mod analysis;
mod resolver;

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    error::{Error, Result},
    model::{Model, RelationDefinition},
    store::{MemoryStore, Tuple, TupleStore},
    types::{
        AccessibleObjectRow, AccessibleSubjectRow, CheckResult, Object, RelationshipTuple, Subject,
        Trace,
    },
};

use analysis::{Analysis, RelationInfo};
use resolver::Resolver;

/// Resolution limits.
///
/// The default matches a check: 25 parent or userset hops resolve and the 26th
/// raises "resolution too complex". Lists use one step less, so they raise
/// rather than return a partial answer.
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

/// One node in a resolution trace.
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

/// The authorization engine.
///
/// An engine is immutable after construction: the model and tuple store are
/// both fixed. To observe new tuples, construct a new engine or refresh the
/// store snapshot. This makes checks deterministic and safe to run in a
/// WebAssembly client without locks.
pub struct Engine {
    model: Model,
    store: Arc<dyn TupleStore>,
    analysis: Analysis,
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
        model.validate()?;
        let analysis = Analysis::build(&model);
        Ok(Self {
            model,
            store,
            analysis,
        })
    }

    pub fn from_memory(model: Model, store: MemoryStore) -> Result<Self> {
        Self::new(model, store)
    }

    pub fn model(&self) -> &Model {
        &self.model
    }

    pub fn store(&self) -> &dyn TupleStore {
        self.store.as_ref()
    }

    // ------------------------------------------------------------------
    // Checks
    // ------------------------------------------------------------------

    /// Check a subject against a relation on an object.
    pub fn check(&self, subject: &Subject, relation: &str, object: &Object) -> Result<bool> {
        self.check_with_tuples(subject, relation, object, &[])
    }

    /// Check with request-scoped contextual tuples.
    pub fn check_with_tuples(
        &self,
        subject: &Subject,
        relation: &str,
        object: &Object,
        contextual: &[RelationshipTuple],
    ) -> Result<bool> {
        self.check_with_tuples_and_limits(subject, relation, object, contextual, Limits::default())
    }

    /// Check using explicit limits. Mostly useful for tests and for list
    /// operations, which use a tighter budget.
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
        let context = parse_context(contextual)?;
        let resolver = Resolver::new(self, &context, limits);
        resolver.check_at(subject, relation, object, &[])
    }

    /// The richer result object used by application code.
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

    // ------------------------------------------------------------------
    // Lists
    // ------------------------------------------------------------------

    /// List every accessible object id of a type, sorted ascending.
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
        let context = parse_context(contextual)?;
        let resolver = Resolver::new(self, &context, Limits::LIST);
        resolver.list_objects(subject, relation, object_type, None)
    }

    /// List accessible objects with cursor pagination.
    ///
    /// Rows are sorted by object id. `after` is exclusive. `next_cursor` is
    /// repeated on every row and is `None` on the last page.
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
        let context = parse_context(contextual)?;
        let resolver = Resolver::new(self, &context, Limits::LIST);
        let all = resolver.list_objects(subject, relation, object_type, after)?;
        Ok(paginate_objects(&all, limit))
    }

    /// List every subject that can reach a relation on an object.
    ///
    /// `filters` use `type` for concrete subjects or `type#relation` for
    /// usersets. An empty filter list returns every subject type.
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
        let context = parse_context(contextual)?;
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
        let context = parse_context(contextual)?;
        let filters = parse_filters(filters)?;
        let resolver = Resolver::new(self, &context, Limits::LIST);
        let all = resolver.list_subjects(object, relation, &filters, after)?;
        Ok(paginate_subjects(&all, limit))
    }

    // ------------------------------------------------------------------
    // Explain / expand
    // ------------------------------------------------------------------

    /// Explain a check as a JSON-ready trace.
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
        let context = parse_context(contextual)?;
        let resolver = Resolver::new(self, &context, Limits::default());
        let allowed = resolver.check_at(subject, relation, object, &[])?;
        let mut budget = max_nodes.unwrap_or(100).max(1);
        let root = resolver.trace(subject, relation, object, &[], &mut budget);
        let mut trace = Trace {
            object: object.to_string(),
            relation: relation.to_string(),
            subject: subject.to_string(),
            result: allowed,
            root,
            node_count: 0,
            truncated: budget == 0,
        };
        trace.node_count = trace.root.count();
        Ok(trace)
    }

    /// Build a structural userset tree matching the common expand JSON shape.
    pub fn expand(
        &self,
        object: &Object,
        relation: &str,
        subject_type: Option<&str>,
        max_leaf: Option<usize>,
    ) -> Result<Value> {
        let context = parse_context(&[])?;
        let resolver = Resolver::new(self, &context, Limits::default());
        Ok(resolver.expand(object, relation, subject_type, max_leaf))
    }

    // ------------------------------------------------------------------
    // Internals used by the resolver
    // ------------------------------------------------------------------

    fn info(&self, type_name: &str, relation: &str) -> Option<&RelationInfo> {
        self.analysis.get(type_name, relation)
    }

    fn relation_definition(&self, type_name: &str, relation: &str) -> Option<&RelationDefinition> {
        self.model.relation(type_name, relation)
    }
}

/// A parsed filter such as `user` or `group#member`.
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
                Some((type_name, relation)) if !relation.is_empty() => {
                    (type_name, Some(relation.to_string()))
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

fn parse_context(contextual: &[RelationshipTuple]) -> Result<Vec<Tuple>> {
    contextual
        .iter()
        .map(Tuple::from_wire)
        .collect::<Result<Vec<_>>>()
}

fn paginate_objects(all: &[String], limit: Option<usize>) -> Vec<AccessibleObjectRow> {
    let limit = limit.filter(|limit| *limit > 0);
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
    let limit = limit.filter(|limit| *limit > 0);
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

/// A thin facade matching the usual authorization call shape:
/// `check(subject, relation, resource)`.
///
/// The subject is any [`Subject`]: a user, a service, a repository, a team, a
/// userset such as `group:eng#member`, or any other typed object. There is no
/// special "user" subject type.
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

    /// Check a plain object subject (no userset relation).
    ///
    /// This is the closest shape to `check(subject, relation, resource)` in
    /// languages where the subject and the resource share one object type.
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

/// Build an engine over a model and tuples supplied as JSON.
///
/// The tuple JSON is an array of `{"user","relation","object"}` objects.
pub fn engine_from_json(model_json: &str, tuples_json: &str) -> Result<Engine> {
    let model = Model::from_json(model_json)?;
    let tuples: Vec<RelationshipTuple> = serde_json::from_str(tuples_json)?;
    let store = MemoryStore::from_wire(tuples)?;
    Engine::from_memory(model, store)
}
