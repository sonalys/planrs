#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "test support code reports and fails loudly"
)]
#![cfg(feature = "postgres")]

mod common;

use std::sync::Arc;

use authz::postgres::{self, sqlx};
use authz::{Engine, Model};

#[tokio::test]
async fn conformance_postgres() {
    let Some(url) = std::env::var("AUTHZ_POSTGRES_URL")
        .ok()
        .filter(|value| !value.is_empty())
        .or_else(|| {
            std::env::var("DATABASE_URL")
                .ok()
                .filter(|value| !value.is_empty())
        })
    else {
        if std::env::var_os("CI")
            .is_some_and(|value| !value.is_empty() && value != "0" && value != "false")
        {
            panic!("AUTHZ_POSTGRES_URL or DATABASE_URL must be set when CI is enabled");
        }
        eprintln!("SKIPPED: PostgreSQL conformance requires AUTHZ_POSTGRES_URL or DATABASE_URL");
        return;
    };

    let schema = format!(
        "authz_conformance_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system clock after epoch")
            .as_nanos()
    );

    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(2)
        .after_connect({
            let schema = schema.clone();
            move |connection, _metadata| {
                let schema = schema.clone();
                Box::pin(async move {
                    sqlx::query(sqlx::AssertSqlSafe(format!("SET search_path TO {schema}")))
                        .execute(connection)
                        .await?;
                    Ok(())
                })
            }
        })
        .connect(&url)
        .await
        .expect("connect to PostgreSQL");

    sqlx::query(sqlx::AssertSqlSafe(format!("CREATE SCHEMA {schema}")))
        .execute(&pool)
        .await
        .expect("create test schema");
    postgres::migrate(&pool).await.expect("create authz tables");

    let mut failures = Vec::new();
    let mut cases = 0usize;
    let mut assertions = 0usize;

    for fixture in common::load_fixtures() {
        cases += 1;
        for (stage_index, stage) in fixture.case.stages.iter().enumerate() {
            postgres::replace_tuples(&pool, stage.relationship_tuples())
                .await
                .unwrap_or_else(|error| {
                    panic!(
                        "{} / {} / stage {stage_index}: failed to load tuples: {error}",
                        fixture.file_name, fixture.case.name
                    )
                });
            let store = postgres::load_store(&pool)
                .await
                .expect("load PostgreSQL snapshot");
            let model = Model::parse(&stage.model).unwrap_or_else(|error| {
                panic!(
                    "{} / {} / stage {stage_index}: model failed to parse: {error}",
                    fixture.file_name, fixture.case.name
                )
            });
            let engine = Engine::with_store(model, Arc::new(store)).unwrap();
            failures.extend(common::run_stage(
                &fixture.file_name,
                &fixture.case.name,
                stage_index,
                stage,
                &engine,
                &mut assertions,
            ));
        }
    }

    sqlx::query(sqlx::AssertSqlSafe(format!("DROP SCHEMA {schema} CASCADE")))
        .execute(&pool)
        .await
        .expect("drop test schema");
    pool.close().await;

    assert!(cases > 0, "postgres: no conformance fixtures found");
    if !failures.is_empty() {
        let shown = failures
            .iter()
            .take(60)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n");
        panic!(
            "postgres: {} of {} assertions failed across {} test cases:\n{shown}",
            failures.len(),
            assertions,
            cases
        );
    }
    eprintln!("postgres: {assertions} assertions across {cases} test cases passed");
}
