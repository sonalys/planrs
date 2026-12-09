use std::fmt;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};

/// A typed resource identifier, written `type:id`.
///
/// The same type is used for subjects and resources: authorization checks are
/// always *subject*, *relation*, *resource*, and both sides are typed objects.
pub type Resource = Object;

/// A typed object identifier, written `type:id`.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct Object {
    #[serde(rename = "type")]
    pub type_name: String,
    pub id: String,
}

impl Object {
    pub fn new(type_name: impl Into<String>, id: impl Into<String>) -> Self {
        Self {
            type_name: type_name.into(),
            id: id.into(),
        }
    }

    /// Parse the canonical `type:id` form.
    pub fn parse(value: &str) -> Result<Self> {
        let (type_name, id) = value
            .split_once(':')
            .ok_or_else(|| Error::invalid_input(format!("object `{value}` is missing `:`")))?;
        if type_name.is_empty() || id.is_empty() {
            return Err(Error::invalid_input(format!(
                "object `{value}` must have a type and an id"
            )));
        }
        if type_name.contains('#') || id.contains('#') {
            return Err(Error::invalid_input(format!(
                "object `{value}` must not contain `#`"
            )));
        }
        Ok(Self::new(type_name, id))
    }

    /// Parse an optional object, treating an empty string as absent.
    pub fn parse_optional(value: &str) -> Result<Option<Self>> {
        if value.is_empty() {
            Ok(None)
        } else {
            Self::parse(value).map(Some)
        }
    }

    pub fn is_wildcard(&self) -> bool {
        self.id == "*"
    }

    /// Convert to the canonical `type:id` form.
    pub fn to_string_form(&self) -> String {
        format!("{}:{}", self.type_name, self.id)
    }
}

impl fmt::Display for Object {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}", self.type_name, self.id)
    }
}

/// A subject: any typed object, optionally narrowed to a userset relation
/// (`group:engineering#member`).
///
/// Subjects are not limited to users. A repository, service, team, folder, or
/// any other object type can be a subject, and a userset subject expands to
/// the members of that relation.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct Subject {
    #[serde(flatten)]
    pub object: Object,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relation: Option<String>,
}

impl Subject {
    pub fn object(object: Object) -> Self {
        Self {
            object,
            relation: None,
        }
    }

    pub fn new(type_name: impl Into<String>, id: impl Into<String>) -> Self {
        Self::object(Object::new(type_name, id))
    }

    pub fn userset(
        type_name: impl Into<String>,
        id: impl Into<String>,
        relation: impl Into<String>,
    ) -> Self {
        Self {
            object: Object::new(type_name, id),
            relation: Some(relation.into()),
        }
    }

    /// Parse `type:id` or `type:id#relation`.
    pub fn parse(value: &str) -> Result<Self> {
        let (object_part, relation) = match value.split_once('#') {
            Some((object, relation)) => {
                if relation.is_empty() {
                    return Err(Error::invalid_input(format!(
                        "subject `{value}` has an empty userset relation"
                    )));
                }
                if relation.contains('#') {
                    return Err(Error::invalid_input(format!(
                        "subject `{value}` must not contain multiple `#` separators"
                    )));
                }
                (object, Some(relation.to_string()))
            }
            None => (value, None),
        };
        let object = Object::parse(object_part)?;
        if object.is_wildcard() && relation.is_some() {
            return Err(Error::invalid_input(format!(
                "subject `{value}` cannot combine a wildcard with a userset relation"
            )));
        }
        Ok(Self { object, relation })
    }

    pub fn type_name(&self) -> &str {
        &self.object.type_name
    }

    pub fn id(&self) -> &str {
        &self.object.id
    }

    pub fn is_wildcard(&self) -> bool {
        self.relation.is_none() && self.object.is_wildcard()
    }

    pub fn is_userset(&self) -> bool {
        self.relation.is_some()
    }

    pub fn to_string_form(&self) -> String {
        match &self.relation {
            Some(relation) => format!("{}#{}", self.object, relation),
            None => self.object.to_string(),
        }
    }
}

impl fmt::Display for Subject {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.relation {
            Some(relation) => write!(f, "{}#{}", self.object, relation),
            None => self.object.fmt(f),
        }
    }
}

impl From<Object> for Subject {
    fn from(object: Object) -> Self {
        Self::object(object)
    }
}

/// A relationship tuple in its wire form.
///
/// The `user` field is the *subject* and may name any typed object or userset;
/// the name is kept for wire compatibility. The `object` field is the
/// resource. The field names match the common tuple JSON shape:
///
/// ```json
/// {"user":"group:eng#member","relation":"viewer","object":"document:1"}
/// ```
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct RelationshipTuple {
    pub user: String,
    pub relation: String,
    pub object: String,
}

impl RelationshipTuple {
    pub fn new(
        subject: impl Into<String>,
        relation: impl Into<String>,
        object: impl Into<String>,
    ) -> Self {
        Self {
            user: subject.into(),
            relation: relation.into(),
            object: object.into(),
        }
    }

    pub fn subject(&self) -> Result<Subject> {
        Subject::parse(&self.user)
    }

    pub fn object(&self) -> Result<Object> {
        Object::parse(&self.object)
    }

    pub(crate) fn parsed(&self) -> Result<(Subject, &str, Object)> {
        if self.relation.is_empty() {
            return Err(Error::invalid_input("tuple relation must not be empty"));
        }
        Ok((self.subject()?, self.relation.as_str(), self.object()?))
    }
}

/// One row from a bulk permission check.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BulkCheckRow {
    /// 1-based input position.
    pub idx: i32,
    /// `1` when allowed, `0` when denied.
    pub allowed: i32,
}

/// One page row from `list_accessible_objects`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccessibleObjectRow {
    pub object_id: String,
    pub next_cursor: Option<String>,
}

/// One page row from `list_accessible_subjects`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccessibleSubjectRow {
    pub subject_id: String,
    pub next_cursor: Option<String>,
}

/// A permission check result with the reason attached.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckResult {
    pub allowed: bool,
}

/// A resolution trace document.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Trace {
    pub object: String,
    pub relation: String,
    pub subject: String,
    pub result: bool,
    pub root: crate::TraceNode,
    pub node_count: usize,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
}

impl Trace {
    pub fn to_json(&self) -> serde_json::Value {
        serde_json::to_value(self).unwrap_or(serde_json::Value::Null)
    }
}
