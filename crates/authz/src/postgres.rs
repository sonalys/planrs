//! PostgreSQL storage helpers.
//!
//! The engine itself is storage agnostic. This module defines a small snapshot
//! schema and loads it into a [`MemoryStore`], which is the same store the
//! browser uses. The server can refresh the snapshot when tuples change.
//!
//! ```text
//! let engine = authz::postgres::load_engine(&pool).await?;
//! let allowed = engine
//!     .sql()
//!     .check_permission("user", "123", "viewer", "document", "456")?;
//! ```

pub use sqlx;

use sqlx::{PgPool, Row};

use crate::{
    engine::Engine,
    error::{Error, Result},
    model::Model,
    store::MemoryStore,
    types::RelationshipTuple,
};

/// Idempotent DDL for the snapshot tables.
pub const SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS authz_tuples (
    subject_type      TEXT NOT NULL,
    subject_id        TEXT NOT NULL,
    subject_relation  TEXT NOT NULL DEFAULT '',
    relation          TEXT NOT NULL,
    object_type       TEXT NOT NULL,
    object_id         TEXT NOT NULL,
    PRIMARY KEY (subject_type, subject_id, subject_relation, relation, object_type, object_id)
);

CREATE INDEX IF NOT EXISTS authz_tuples_object_idx
    ON authz_tuples (object_type, object_id, relation);
CREATE INDEX IF NOT EXISTS authz_tuples_subject_idx
    ON authz_tuples (subject_type, subject_id);

CREATE TABLE IF NOT EXISTS authz_models (
    singleton  BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
    model_json JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
"#;

/// Create the snapshot tables if they do not exist.
pub async fn migrate(pool: &PgPool) -> Result<()> {
    for statement in SCHEMA_SQL.split(';') {
        let statement = statement.trim();
        if statement.is_empty() {
            continue;
        }
        sqlx::query(statement)
            .execute(pool)
            .await
            .map_err(|error| Error::store(format!("failed to create authz tables: {error}")))?;
    }
    Ok(())
}

/// Load the stored model.
pub async fn load_model(pool: &PgPool) -> Result<Model> {
    let row = sqlx::query("SELECT model_json::text AS model_json FROM authz_models LIMIT 1")
        .fetch_optional(pool)
        .await
        .map_err(|error| Error::store(format!("failed to load authz model: {error}")))?
        .ok_or_else(|| Error::store("no authorization model has been stored"))?;
    let json: String = row
        .try_get("model_json")
        .map_err(|error| Error::store(format!("invalid authz model column: {error}")))?;
    Model::from_json(&json)
}

/// Persist the model (replacing the previous one).
pub async fn save_model(pool: &PgPool, model: &Model) -> Result<()> {
    sqlx::query(
        "INSERT INTO authz_models (singleton, model_json, updated_at)
         VALUES (TRUE, $1::jsonb, now())
         ON CONFLICT (singleton)
         DO UPDATE SET model_json = EXCLUDED.model_json, updated_at = now()",
    )
    .bind(model.to_json_string())
    .execute(pool)
    .await
    .map_err(|error| Error::store(format!("failed to save authz model: {error}")))?;
    Ok(())
}

/// Load all tuples from PostgreSQL into a [`MemoryStore`].
pub async fn load_store(pool: &PgPool) -> Result<MemoryStore> {
    let rows = sqlx::query(
        "SELECT subject_type, subject_id, subject_relation, relation, object_type, object_id
         FROM authz_tuples",
    )
    .fetch_all(pool)
    .await
    .map_err(|error| Error::store(format!("failed to load authz tuples: {error}")))?;

    let mut tuples = Vec::with_capacity(rows.len());
    for row in rows {
        let subject_type: String = row
            .try_get("subject_type")
            .map_err(|error| Error::store(format!("invalid subject_type: {error}")))?;
        let subject_id: String = row
            .try_get("subject_id")
            .map_err(|error| Error::store(format!("invalid subject_id: {error}")))?;
        let subject_relation: Option<String> = row
            .try_get("subject_relation")
            .map_err(|error| Error::store(format!("invalid subject_relation: {error}")))?;
        let relation: String = row
            .try_get("relation")
            .map_err(|error| Error::store(format!("invalid relation: {error}")))?;
        let object_type: String = row
            .try_get("object_type")
            .map_err(|error| Error::store(format!("invalid object_type: {error}")))?;
        let object_id: String = row
            .try_get("object_id")
            .map_err(|error| Error::store(format!("invalid object_id: {error}")))?;

        let user = match subject_relation {
            Some(subject_relation) if !subject_relation.is_empty() => {
                format!("{subject_type}:{subject_id}#{subject_relation}")
            }
            _ => format!("{subject_type}:{subject_id}"),
        };
        tuples.push(RelationshipTuple {
            user,
            relation,
            object: format!("{object_type}:{object_id}"),
        });
    }

    MemoryStore::from_wire(tuples)
}

/// Load the model and tuples and build a ready-to-use engine.
pub async fn load_engine(pool: &PgPool) -> Result<Engine> {
    let model = load_model(pool).await?;
    let store = load_store(pool).await?;
    Engine::from_memory(model, store)
}

/// Replace all tuples in the snapshot table.
pub async fn replace_tuples(
    pool: &PgPool,
    tuples: impl IntoIterator<Item = RelationshipTuple>,
) -> Result<()> {
    let mut transaction = pool
        .begin()
        .await
        .map_err(|error| Error::store(format!("failed to start transaction: {error}")))?;
    sqlx::query("DELETE FROM authz_tuples")
        .execute(&mut *transaction)
        .await
        .map_err(|error| Error::store(format!("failed to clear authz tuples: {error}")))?;
    for tuple in tuples {
        let subject = crate::Subject::parse(&tuple.user)?;
        let object = crate::Object::parse(&tuple.object)?;
        sqlx::query(
            "INSERT INTO authz_tuples
                (subject_type, subject_id, subject_relation, relation, object_type, object_id)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT DO NOTHING",
        )
        .bind(subject.type_name())
        .bind(subject.id())
        .bind(subject.relation.as_deref().unwrap_or(""))
        .bind(&tuple.relation)
        .bind(&object.type_name)
        .bind(&object.id)
        .execute(&mut *transaction)
        .await
        .map_err(|error| Error::store(format!("failed to insert authz tuple: {error}")))?;
    }
    transaction
        .commit()
        .await
        .map_err(|error| Error::store(format!("failed to commit authz tuples: {error}")))?;
    Ok(())
}
