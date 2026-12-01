# authz

Relationship-based authorization for SQL-backed stores.

`authz` answers the questions an authorization system needs:

- Does a subject hold a relation on a resource?
- Which resources can a subject reach?
- Which subjects can reach a resource?
- Why?

It is a small, synchronous engine. It reads tuples through a `TupleStore`
trait, so the same resolver runs:

- in the browser or an offline WebAssembly module over an in-memory snapshot,
- on the server over a PostgreSQL snapshot,
- in tests over `MemoryStore`.

The model is schema 1.1: object types declare relations, and relations are
built from direct assignments, computed relations, tuple-to-userset
inheritance, unions, intersections, and exclusions. Nothing about a
particular application's entity names is compiled into the engine.

## Call shape

Every check is **subject**, **relation**, **resource**. The subject is any
typed object, not just a user, and may be a userset such as
`group:engineering#member`.

```rust
use authz::{Engine, MemoryStore, Model, Object, Subject};

let model = Model::parse(r#"
model
  schema 1.1

type user

type group
  relations
    define member: [user]

type repository
  relations
    define reader: [user, group#member]
    define writer: [user, group#member]
    define can_read: reader or writer
    define can_write: writer
"#)?;

let mut store = MemoryStore::new();
store.add("group:eng#member", "reader", "repository:my-repo")?;
store.add("user:alice", "member", "group:eng")?;

let engine = Engine::from_memory(model, store)?;
let checker = engine.checker();

let allowed = checker.check(
    &Subject::new("user", "alice"),
    "can_read",
    &Object::new("repository", "my-repo"),
)?;
assert!(allowed);
```

A `Checker` is just a borrowed view of an `Engine`; the engine itself has the
same `check` method.

## SQL-shaped API

`engine.sql()` exposes the entry points applications usually call from SQL:

```rust
let api = engine.sql();

let allowed = api.check_permission(
    "user", "alice", "can_read", "repository", "my-repo",
)?;

let rows = api.list_accessible_objects(
    "user", "alice", "can_read", "repository", None, None,
)?;

let subjects = api.list_accessible_subjects(
    "repository", "my-repo", "can_read", "group#member", None, None,
)?;
```

The methods mirror `check_permission`, `check_permission_bulk`,
`list_accessible_objects`, `list_accessible_subjects`, `accessible_objects`,
`explain_permission`, and `expand_permission`. A browser build can expose the
same names to JavaScript and the server can call them from Rust; the engine
behind them is identical.

## Model storage

The model is plain JSON (`Model::to_json_string` / `Model::from_json`) and the
DSL parser is available at runtime (`Model::parse`). Applications can keep the
model in a database column, seed it from a migration, or construct it in code.
The JSON shape is stable and round-trips exactly.

## PostgreSQL

Enable the `postgres` feature. `authz::postgres` provides:

- `SCHEMA_SQL` / `migrate` for the snapshot tables,
- `save_model` / `load_model`,
- `load_store` / `load_engine`,
- `replace_tuples`.

```rust
let engine = authz::postgres::load_engine(&pool).await?;
```

The server loads a snapshot so checks stay synchronous and free of database
round trips per branch. Refresh the snapshot when tuples change.

## WebAssembly

Build for `wasm32-unknown-unknown` with the `wasm` feature. The module exposes
an `Authz` class with `check_permission`, `check_subject`, `list_objects`,
`list_subjects`, `model_json`, and `set_tuples`. Everything is synchronous and
JSON-in/JSON-out at the boundary.

## Development

```sh
cargo test -p authz
cargo clippy -p authz --all-targets --all-features -- -D warnings
cargo build -p authz --target wasm32-unknown-unknown --features wasm
```

The conformance suite under `tests/fixtures` exercises checks, object lists,
subject lists, contextual tuples, wildcards, intersections, exclusions,
recursive parent walks, userset subjects, and depth limits.

## Behavior is specified by tests

The SQL contract, depth limits, and model round-trips are encoded in the test
suite rather than this README:

- [Semantics tests](tests/semantics.rs) — subject/relation/resource checks,
  usersets, wildcards, contextual tuples, depth limits, the hard recursion
  bound for stored tuples the model does not allow, and model JSON
  round-trips.
- [Conformance fixtures](tests/fixtures) — shared cases run against the
  in-memory, GlueSQL, and PostgreSQL stores.
- [DSL tests](src/model/dsl.rs) — parsing, precedence, and invalid models.
- [SQL API tests](src/sql.rs) — integer check results, bulk checks, list
  shapes, and unknown types/relations returning `0` or no rows.
