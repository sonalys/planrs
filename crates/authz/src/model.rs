use std::collections::{BTreeMap, BTreeSet, HashSet};

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};

mod dsl;

/// A parsed relationship model.
///
/// The model is plain data: it can be loaded from the schema DSL, from JSON
/// stored in a database, or be written directly. All rules are explicit in
/// [`Rewrite`]; there are no hard-coded object types or relation names.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Model {
    #[serde(default = "default_schema_version")]
    pub schema_version: String,
    pub types: Vec<TypeDefinition>,
}

fn default_schema_version() -> String {
    "1.1".to_string()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TypeDefinition {
    pub name: String,
    #[serde(default)]
    pub relations: Vec<RelationDefinition>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelationDefinition {
    pub name: String,
    pub rewrite: Rewrite,
    /// All direct types declared for the relation, from every `[..]` node in
    /// its rewrite. These are the types a tuple may name.
    #[serde(default)]
    pub direct_types: Vec<DirectTypeRef>,
}

/// A type restriction on a direct assignment.
///
/// * `user` — any concrete user object.
/// * `user:*` — the public wildcard.
/// * `group#member` — a userset; the subject must be a member of the group.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct DirectTypeRef {
    #[serde(rename = "type")]
    pub type_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relation: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub wildcard: bool,
}

impl DirectTypeRef {
    pub fn new(type_name: impl Into<String>) -> Self {
        Self {
            type_name: type_name.into(),
            relation: None,
            wildcard: false,
        }
    }

    pub fn userset(type_name: impl Into<String>, relation: impl Into<String>) -> Self {
        Self {
            type_name: type_name.into(),
            relation: Some(relation.into()),
            wildcard: false,
        }
    }

    pub fn wildcard(type_name: impl Into<String>) -> Self {
        Self {
            type_name: type_name.into(),
            relation: None,
            wildcard: true,
        }
    }

    pub fn is_userset(&self) -> bool {
        self.relation.is_some()
    }
}

/// A relation rewrite.
///
/// Every relation is an expression over four primitives:
///
/// * [`Rewrite::This`] — a direct tuple on the relation itself.
/// * [`Rewrite::Computed`] — another relation on the same object.
/// * [`Rewrite::TupleToUserset`] — a relation on a linked parent object.
/// * the boolean combinators below.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Rewrite {
    /// Direct assignment: `[user, group#member]`.
    This,
    /// Computed userset: `editor`.
    Computed { relation: String },
    /// Tuple-to-userset: `viewer from parent`.
    TupleToUserset { tupleset: String, computed: String },
    /// `a or b or c`.
    Union { children: Vec<Self> },
    /// `a and b and c`.
    Intersection { children: Vec<Self> },
    /// `a but not b`.
    Difference {
        base: Box<Self>,
        subtract: Box<Self>,
    },
}

impl Rewrite {
    pub fn union(children: Vec<Self>) -> Self {
        match <[Self; 1]>::try_from(children) {
            Ok([only]) => only,
            Err(children) => Self::Union { children },
        }
    }

    pub fn intersection(children: Vec<Self>) -> Self {
        match <[Self; 1]>::try_from(children) {
            Ok([only]) => only,
            Err(children) => Self::Intersection { children },
        }
    }

    pub fn difference(base: Self, subtract: Self) -> Self {
        Self::Difference {
            base: Box::new(base),
            subtract: Box::new(subtract),
        }
    }

    /// Visit every subtree in evaluation order.
    pub fn walk(&self, visitor: &mut impl FnMut(&Self)) {
        visitor(self);
        match self {
            Self::This | Self::Computed { .. } | Self::TupleToUserset { .. } => {}
            Self::Union { children } | Self::Intersection { children } => {
                for child in children {
                    child.walk(visitor);
                }
            }
            Self::Difference { base, subtract } => {
                base.walk(visitor);
                subtract.walk(visitor);
            }
        }
    }

    /// True when the rewrite contains a direct assignment (`Rewrite::This`).
    pub fn has_direct(&self) -> bool {
        match self {
            Self::This => true,
            Self::Computed { .. } | Self::TupleToUserset { .. } => false,
            Self::Union { children } | Self::Intersection { children } => {
                children.iter().any(Self::has_direct)
            }
            Self::Difference { base, subtract } => base.has_direct() || subtract.has_direct(),
        }
    }

    pub fn has_tuple_to_userset(&self) -> bool {
        let mut found = false;
        self.walk(&mut |rewrite| {
            if matches!(rewrite, Self::TupleToUserset { .. }) {
                found = true;
            }
        });
        found
    }

    pub fn has_intersection(&self) -> bool {
        let mut found = false;
        self.walk(&mut |rewrite| {
            if matches!(rewrite, Self::Intersection { .. }) {
                found = true;
            }
        });
        found
    }

    pub fn has_difference(&self) -> bool {
        let mut found = false;
        self.walk(&mut |rewrite| {
            if matches!(rewrite, Self::Difference { .. }) {
                found = true;
            }
        });
        found
    }
}

impl Model {
    /// Parse the schema DSL.
    pub fn parse(input: &str) -> Result<Self> {
        let model = dsl::parse(input)?;
        model.validate()?;
        Ok(model)
    }

    /// Deserialize a model previously produced by [`Model::to_json`].
    pub fn from_json(input: &str) -> Result<Self> {
        let model: Self = serde_json::from_str(input)?;
        model.validate()?;
        Ok(model)
    }

    /// Deserialize a model from a JSON value.
    pub fn from_json_value(value: serde_json::Value) -> Result<Self> {
        let model: Self = serde_json::from_value(value)?;
        model.validate()?;
        Ok(model)
    }

    #[expect(
        clippy::expect_used,
        reason = "the model holds only strings, lists, and string-keyed maps"
    )]
    pub fn to_json(&self) -> serde_json::Value {
        serde_json::to_value(self).expect("model is always JSON-serializable")
    }

    #[expect(
        clippy::expect_used,
        reason = "the model holds only strings, lists, and string-keyed maps"
    )]
    pub fn to_json_string(&self) -> String {
        serde_json::to_string(self).expect("model is always JSON-serializable")
    }

    pub fn type_definition(&self, name: &str) -> Option<&TypeDefinition> {
        self.types.iter().find(|definition| definition.name == name)
    }

    pub fn relation(&self, type_name: &str, relation: &str) -> Option<&RelationDefinition> {
        self.type_definition(type_name)?
            .relations
            .iter()
            .find(|definition| definition.name == relation)
    }

    pub fn has_relation(&self, type_name: &str, relation: &str) -> bool {
        self.relation(type_name, relation).is_some()
    }

    /// Relations that accept a direct tuple on objects of this type.
    pub fn assignable_relations(&self, type_name: &str) -> Vec<&RelationDefinition> {
        self.type_definition(type_name)
            .map_or_default(|definition| {
                definition
                    .relations
                    .iter()
                    .filter(|relation| !relation.direct_types.is_empty())
                    .collect()
            })
    }

    /// Every type that can appear as a subject.
    pub fn subject_types(&self) -> Vec<String> {
        let mut seen = BTreeSet::new();
        for type_definition in &self.types {
            for relation in &type_definition.relations {
                for direct_type in &relation.direct_types {
                    seen.insert(direct_type.type_name.clone());
                }
            }
        }
        seen.into_iter().collect()
    }

    /// Validate the whole model.
    ///
    /// The checks mirror what the resolver assumes: every referenced type and
    /// relation exists, tuple-to-userset links point at object types, and
    /// computed relations do not form a cycle.
    pub fn validate(&self) -> Result<()> {
        if self.types.is_empty() {
            return Err(Error::invalid_model("model has no object types"));
        }

        let mut types = BTreeMap::new();
        for definition in &self.types {
            validate_identifier(&definition.name, "type")?;
            if types.insert(definition.name.as_str(), definition).is_some() {
                return Err(Error::invalid_model(format!(
                    "duplicate type `{}`",
                    definition.name
                )));
            }
        }

        for definition in &self.types {
            let mut relations = BTreeSet::new();
            for relation in &definition.relations {
                validate_identifier(&relation.name, "relation")?;
                if !relations.insert(relation.name.as_str()) {
                    return Err(Error::invalid_model(format!(
                        "duplicate relation `{}#{}`",
                        definition.name, relation.name
                    )));
                }
                Self::validate_relation(definition, relation, &types)?;
            }
        }

        self.validate_computed_cycles()?;
        Ok(())
    }

    fn validate_relation(
        definition: &TypeDefinition,
        relation: &RelationDefinition,
        types: &BTreeMap<&str, &TypeDefinition>,
    ) -> Result<()> {
        let at = format!("{}#{}", definition.name, relation.name);
        if relation.direct_types.is_empty() && relation.rewrite.has_direct() {
            return Err(Error::invalid_model(format!(
                "{at} has a direct assignment but no allowed types"
            )));
        }

        for direct_type in &relation.direct_types {
            let Some(target) = types.get(direct_type.type_name.as_str()) else {
                return Err(Error::invalid_model(format!(
                    "{at} refers to undefined type `{}`",
                    direct_type.type_name
                )));
            };
            if let Some(subject_relation) = &direct_type.relation
                && !target
                    .relations
                    .iter()
                    .any(|item| &item.name == subject_relation)
            {
                return Err(Error::invalid_model(format!(
                    "{at} refers to undefined relation `{}#{}`",
                    direct_type.type_name, subject_relation
                )));
            }
            if direct_type.wildcard && direct_type.relation.is_some() {
                return Err(Error::invalid_model(format!(
                    "{at} cannot combine `:*` with a userset relation"
                )));
            }
        }

        let mut error: Option<Error> = None;
        let mut this_count = 0usize;
        relation.rewrite.walk(&mut |rewrite| {
            if error.is_some() {
                return;
            }
            match rewrite {
                Rewrite::This => {
                    this_count += 1;
                    if this_count > 1 {
                        error = Some(Error::invalid_model(format!(
                            "{at} cannot contain more than one direct assignment `[...]`"
                        )));
                    }
                }
                Rewrite::Computed { relation: name } => {
                    if !definition.relations.iter().any(|item| &item.name == name) {
                        error = Some(Error::invalid_model(format!(
                            "{at} refers to undefined relation `{}#{name}`",
                            definition.name
                        )));
                    }
                }
                Rewrite::TupleToUserset { tupleset, computed } => {
                    let Some(linking) =
                        definition.relations.iter().find(|item| &item.name == tupleset)
                    else {
                        error = Some(Error::invalid_model(format!(
                            "{at} uses undefined linking relation `{}#{tupleset}`",
                            definition.name
                        )));
                        return;
                    };
                    if !matches!(linking.rewrite, Rewrite::This) {
                        error = Some(Error::invalid_model(format!(
                            "{at} uses `{computed} from {tupleset}` but `{}#{tupleset}` must be a direct relation",
                            definition.name
                        )));
                        return;
                    }
                    let target_types: Vec<&DirectTypeRef> = linking
                        .direct_types
                        .iter()
                        .filter(|direct| direct.relation.is_none() && !direct.wildcard)
                        .collect();
                    if target_types.is_empty() {
                        error = Some(Error::invalid_model(format!(
                            "{at} uses `{computed} from {tupleset}` but `{}#{tupleset}` has no object types",
                            definition.name
                        )));
                        return;
                    }
                    let mut found = false;
                    for target in target_types {
                        let Some(target_type) = types.get(target.type_name.as_str()) else {
                            error = Some(Error::invalid_model(format!(
                                "{at} links to undefined type `{}`",
                                target.type_name
                            )));
                            return;
                        };
                        if target_type.relations.iter().any(|item| item.name == *computed) {
                            found = true;
                        }
                    }
                    if !found {
                        error = Some(Error::invalid_model(format!(
                            "{at} uses `{computed} from {tupleset}` but no linked type defines `{computed}`"
                        )));
                    }
                }
                Rewrite::Union { children } => {
                    if children.is_empty() {
                        error = Some(Error::invalid_model(format!("{at} has an empty union")));
                    }
                }
                Rewrite::Intersection { children } => {
                    if children.is_empty() {
                        error = Some(Error::invalid_model(format!(
                            "{at} has an empty intersection"
                        )));
                    }
                }
                Rewrite::Difference { .. } => {}
            }
        });
        if let Some(error) = error {
            return Err(error);
        }

        Ok(())
    }

    /// Reject cycles made only of computed relations.
    ///
    /// Recursion through a parent or a userset is allowed and handled by the
    /// resolver's cycle detection; a pure alias cycle has no base case.
    fn validate_computed_cycles(&self) -> Result<()> {
        for definition in &self.types {
            let mut graph: BTreeMap<String, Vec<String>> = BTreeMap::new();
            for relation in &definition.relations {
                let mut edges = Vec::new();
                relation.rewrite.walk(&mut |rewrite| {
                    if let Rewrite::Computed { relation } = rewrite {
                        edges.push(relation.clone());
                    }
                });
                graph.insert(relation.name.clone(), edges);
            }

            let mut done = HashSet::new();
            for relation in &definition.relations {
                let mut visiting = HashSet::new();
                if computed_cycle(&relation.name, &graph, &mut visiting, &mut done) {
                    return Err(Error::invalid_model(format!(
                        "cyclic computed relation in type `{}`",
                        definition.name
                    )));
                }
            }
        }
        Ok(())
    }
}

fn validate_identifier(value: &str, kind: &str) -> Result<()> {
    let mut chars = value.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphabetic() || first == '_' => {}
        _ => {
            return Err(Error::invalid_model(format!(
                "{kind} name `{value}` must start with a letter or underscore"
            )));
        }
    }
    if !chars.all(|character| character.is_ascii_alphanumeric() || character == '_') {
        return Err(Error::invalid_model(format!(
            "{kind} name `{value}` contains invalid characters"
        )));
    }
    Ok(())
}

impl std::str::FromStr for Model {
    type Err = Error;

    fn from_str(input: &str) -> Result<Self> {
        Self::parse(input)
    }
}

/// Whether following computed relations from `node` returns to a relation
/// that is still being visited.
fn computed_cycle(
    node: &str,
    graph: &BTreeMap<String, Vec<String>>,
    visiting: &mut HashSet<String>,
    done: &mut HashSet<String>,
) -> bool {
    if done.contains(node) {
        return false;
    }
    if !visiting.insert(node.to_string()) {
        return true;
    }
    if let Some(edges) = graph.get(node) {
        for edge in edges {
            if computed_cycle(edge, graph, visiting, done) {
                return true;
            }
        }
    }
    visiting.remove(node);
    done.insert(node.to_string());
    false
}
