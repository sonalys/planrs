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

use sqlx::{Executor, PgPool, Postgres, Row};

use crate::{
    engine::Engine,
    error::{Error, Result},
    model::Model,
    store::{MemoryStore, Tuple},
    types::{Object, RelationshipTuple, Subject},
};

/// Idempotent DDL for the snapshot tables.
pub const SCHEMA_SQL: &str = r"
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

CREATE TABLE IF NOT EXISTS authz_models (
    singleton  BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
    model_json JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
";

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
    load_model_with(pool).await
}

async fn load_model_with<'e, E>(executor: E) -> Result<Model>
where
    E: Executor<'e, Database = Postgres>,
{
    let row = sqlx::query("SELECT model_json::text AS model_json FROM authz_models LIMIT 1")
        .fetch_optional(executor)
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
    model.validate()?;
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
    load_store_with(pool).await
}

async fn load_store_with<'e, E>(executor: E) -> Result<MemoryStore>
where
    E: Executor<'e, Database = Postgres>,
{
    let rows = sqlx::query(
        "SELECT subject_type, subject_id, subject_relation, relation, object_type, object_id
         FROM authz_tuples
         ORDER BY object_type, object_id, relation, subject_type, subject_id, subject_relation",
    )
    .fetch_all(executor)
    .await
    .map_err(|error| Error::store(format!("failed to load authz tuples: {error}")))?;

    let mut store = MemoryStore::new();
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

        if subject_type.is_empty()
            || subject_id.is_empty()
            || relation.is_empty()
            || object_type.is_empty()
            || object_id.is_empty()
        {
            return Err(Error::store("authz_tuples row contains an empty column"));
        }

        let subject = match subject_relation {
            Some(subject_relation) if !subject_relation.is_empty() => {
                Subject::userset(subject_type, subject_id, subject_relation)
            }
            _ => Subject::new(subject_type, subject_id),
        };
        let object = Object::new(object_type, object_id);
        store.insert(Tuple::new(subject, relation, object));
    }

    Ok(store)
}

/// Load the model and tuples from a single read-only repeatable-read snapshot
/// and build a ready-to-use engine.
pub async fn load_engine(pool: &PgPool) -> Result<Engine> {
    let mut transaction = pool
        .begin()
        .await
        .map_err(|error| Error::store(format!("failed to start read transaction: {error}")))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *transaction)
        .await
        .map_err(|error| {
            Error::store(format!(
                "failed to configure read-only transaction: {error}"
            ))
        })?;
    let model = load_model_with(&mut *transaction).await?;
    let store = load_store_with(&mut *transaction).await?;
    transaction
        .commit()
        .await
        .map_err(|error| Error::store(format!("failed to finish read transaction: {error}")))?;
    Engine::from_memory(model, store)
}

/// Replace all tuples in the snapshot table.
pub async fn replace_tuples(
    pool: &PgPool,
    tuples: impl IntoIterator<Item = RelationshipTuple>,
) -> Result<()> {
    let mut subject_types = Vec::new();
    let mut subject_ids = Vec::new();
    let mut subject_relations = Vec::new();
    let mut relations = Vec::new();
    let mut object_types = Vec::new();
    let mut object_ids = Vec::new();

    for raw in tuples {
        let tuple = Tuple::from_wire(&raw)?;
        subject_types.push(tuple.subject.object.type_name);
        subject_ids.push(tuple.subject.object.id);
        subject_relations.push(tuple.subject.relation.unwrap_or_default());
        relations.push(tuple.relation);
        object_types.push(tuple.object.type_name);
        object_ids.push(tuple.object.id);
    }

    let mut transaction = pool
        .begin()
        .await
        .map_err(|error| Error::store(format!("failed to start transaction: {error}")))?;
    sqlx::query("DELETE FROM authz_tuples")
        .execute(&mut *transaction)
        .await
        .map_err(|error| Error::store(format!("failed to clear authz tuples: {error}")))?;
    if !subject_types.is_empty() {
        sqlx::query(
            "INSERT INTO authz_tuples
                (subject_type, subject_id, subject_relation, relation, object_type, object_id)
             SELECT * FROM UNNEST(
                $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[]
             )
             ON CONFLICT DO NOTHING",
        )
        .bind(&subject_types)
        .bind(&subject_ids)
        .bind(&subject_relations)
        .bind(&relations)
        .bind(&object_types)
        .bind(&object_ids)
        .execute(&mut *transaction)
        .await
        .map_err(|error| Error::store(format!("failed to insert authz tuples: {error}")))?;
    }
    transaction
        .commit()
        .await
        .map_err(|error| Error::store(format!("failed to commit authz tuples: {error}")))?;
    Ok(())
}
