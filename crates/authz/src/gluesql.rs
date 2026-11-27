//! gluesql-backed tuple store.
//!
//! This is the browser/offline storage adapter. It keeps the same small table
//! shape as the PostgreSQL snapshot adapter:
//!
//! ```sql
//! authz_tuples(subject_type, subject_id, subject_relation, relation, object_type, object_id)
//! ```
//!
//! Queries are the three simple lookups the resolver needs, so the engine
//! never loads the whole tuple set unless the caller chooses to.

use std::sync::{Arc, Mutex};

use gluesql::prelude::{Glue, MemoryStorage, ParamLiteral, Payload, Value};

use crate::{Object, Result, Subject, Tuple, TupleStore, error::Error, types::RelationshipTuple};

const CREATE_TABLE: &str = "\
CREATE TABLE IF NOT EXISTS authz_tuples (
    subject_type TEXT,
    subject_id TEXT,
    subject_relation TEXT NOT NULL DEFAULT '',
    relation TEXT,
    object_type TEXT,
    object_id TEXT
)";

/// A tuple store over an in-memory gluesql database.
///
/// The store can own its database (`new`) or share one the application already
/// uses offline (`from_shared`). Shared access is serialized with a mutex
/// because gluesql execution takes `&mut self`.
#[derive(Clone)]
pub struct GlueStore {
    glue: Arc<Mutex<Glue<MemoryStorage>>>,
}

impl GlueStore {
    /// Create a store with a fresh in-memory database and the tuple table.
    pub fn new() -> Result<Self> {
        Self::from_shared(Arc::new(Mutex::new(Glue::new(MemoryStorage::default()))))
    }

    /// Wrap an existing gluesql database. The tuple table must already exist
    /// (call [`GlueStore::ensure_schema`] if needed).
    pub fn from_shared(glue: Arc<Mutex<Glue<MemoryStorage>>>) -> Result<Self> {
        let store = Self { glue };
        store.ensure_schema()?;
        Ok(store)
    }

    /// Create the tuple table if it does not exist.
    pub fn ensure_schema(&self) -> Result<()> {
        self.execute(CREATE_TABLE).map(|_| ())
    }

    /// Replace every tuple in the store.
    pub fn replace_tuples(
        &self,
        tuples: impl IntoIterator<Item = RelationshipTuple>,
    ) -> Result<()> {
        self.execute("DELETE FROM authz_tuples")?;
        for tuple in tuples {
            self.insert(&tuple)?;
        }
        Ok(())
    }

    /// Insert one tuple.
    pub fn insert(&self, tuple: &RelationshipTuple) -> Result<()> {
        let subject = Subject::parse(&tuple.user)?;
        let object = Object::parse(&tuple.object)?;
        self.execute_with_params(
            "INSERT INTO authz_tuples \
                (subject_type, subject_id, subject_relation, relation, object_type, object_id) \
             VALUES ($1, $2, $3, $4, $5, $6)",
            gluesql::params![
                subject.type_name(),
                subject.id(),
                subject.relation.clone().unwrap_or_default(),
                tuple.relation.clone(),
                object.type_name,
                object.id
            ],
        )
        .map(|_| ())
    }

    fn execute(&self, sql: &str) -> Result<Vec<Payload>> {
        self.glue
            .lock()
            .map_err(|_| Error::store("gluesql store lock poisoned"))?
            .execute(sql)
            .map_err(|error| Error::store(error.to_string()))
    }

    fn execute_with_params(&self, sql: &str, params: Vec<ParamLiteral>) -> Result<Vec<Payload>> {
        self.glue
            .lock()
            .map_err(|_| Error::store("gluesql store lock poisoned"))?
            .execute_with_params(sql, params)
            .map_err(|error| Error::store(error.to_string()))
    }

    fn select_rows(&self, sql: &str, params: Vec<ParamLiteral>) -> Vec<Vec<Value>> {
        match self.execute_with_params(sql, params) {
            Ok(payloads) => {
                let mut rows = Vec::new();
                for payload in payloads {
                    if let Payload::Select { rows: selected, .. } = payload {
                        rows.extend(selected);
                    }
                }
                rows
            }
            Err(_) => Vec::new(),
        }
    }
}

impl TupleStore for GlueStore {
    fn tuples_for_object(&self, object_type: &str, object_id: &str, relation: &str) -> Vec<Tuple> {
        let rows = self.select_rows(
            "SELECT subject_type, subject_id, subject_relation, relation \
             FROM authz_tuples \
             WHERE object_type = $1 AND object_id = $2 AND relation = $3",
            gluesql::params![object_type, object_id, relation],
        );
        rows.into_iter()
            .filter_map(|row| {
                let subject_type = text(row.first()?)?;
                let subject_id = text(row.get(1)?)?;
                let subject_relation = text(row.get(2)?);
                let relation = text(row.get(3)?)?;
                let user = match subject_relation {
                    Some(subject_relation) if !subject_relation.is_empty() => {
                        format!("{subject_type}:{subject_id}#{subject_relation}")
                    }
                    _ => format!("{subject_type}:{subject_id}"),
                };
                Some(Tuple::new(
                    Subject::parse(&user).ok()?,
                    relation,
                    Object::new(object_type, object_id),
                ))
            })
            .collect()
    }

    fn object_ids(&self, object_type: &str) -> Vec<String> {
        let rows = self.select_rows(
            "SELECT DISTINCT object_id FROM authz_tuples \
             WHERE object_type = $1 ORDER BY object_id",
            gluesql::params![object_type],
        );
        rows.iter().filter_map(|row| text(row.first()?)).collect()
    }

    fn subject_refs(&self, subject_type: &str) -> Vec<String> {
        let rows = self.select_rows(
            "SELECT DISTINCT subject_id, subject_relation FROM authz_tuples \
             WHERE subject_type = $1 ORDER BY subject_id",
            gluesql::params![subject_type],
        );
        rows.iter()
            .filter_map(|row| {
                let subject_id = text(row.first()?)?;
                match text(row.get(1)?) {
                    Some(subject_relation) if !subject_relation.is_empty() => {
                        Some(format!("{subject_type}:{subject_id}#{subject_relation}"))
                    }
                    _ => Some(format!("{subject_type}:{subject_id}")),
                }
            })
            .collect()
    }
}

fn text(value: &Value) -> Option<String> {
    match value {
        Value::Str(value) => Some(value.clone()),
        Value::I64(value) => Some(value.to_string()),
        Value::Null => None,
        _ => None,
    }
}
