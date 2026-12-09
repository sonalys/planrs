//! Relationship-based authorization.
#![forbid(unsafe_code)]
//!
//! This crate implements a small, dependency-light relationship graph engine
//! that answers the four questions an authorization system needs:
//!
//! * Does a subject hold a relation on an object? ([`Engine::check`])
//! * Which objects of a type can a subject reach? ([`Engine::list_objects`])
//! * Which subjects can reach an object? ([`Engine::list_subjects`])
//! * Why? ([`Engine::explain`], [`Engine::expand`])
//!
//! The model is a schema 1.1 relationship model: object types declare
//! relations, and relation rules are built from direct assignments, computed
//! relations, tuple-to-userset inheritance, unions, intersections, and
//! exclusions.
//!
//! The engine has no I/O of its own. Tuples are read through the
//! [`TupleStore`] trait, so the exact same resolver runs:
//!
//! * in the browser over an in-memory/offline SQL store,
//! * on the server over a PostgreSQL-backed snapshot,
//! * in tests over [`MemoryStore`].
//!
//! The SQL-shaped entry points live in [`SqlApi`]. Their names and parameter
//! order match the SQL functions applications commonly call
//! (`check_permission`, `list_accessible_objects`, and friends) so a backend
//! can expose them with almost no translation.
//!
//! All checks have the same shape: a subject, a relation, and a resource. The
//! subject is not special-cased as a user; it is any typed object, and may be
//! a userset such as `group:engineering#member`.
//!
//! ```
//! use authz::{Engine, MemoryStore, Model, Object, Subject};
//!
//! let model = Model::parse(r#"
//! model
//!   schema 1.1
//! type user
//! type group
//!   relations
//!     define member: [user]
//! type repository
//!   relations
//!     define reader: [user, group#member]
//!     define can_read: reader
//! "#)?;
//!
//! let mut store = MemoryStore::new();
//! store.add("group:eng#member", "reader", "repository:my-repo")?;
//! store.add("user:alice", "member", "group:eng")?;
//!
//! let engine = Engine::from_memory(model, store)?;
//! let allowed = engine.check(
//!     &Subject::new("user", "alice"),
//!     "can_read",
//!     &Object::new("repository", "my-repo"),
//! )?;
//! assert!(allowed);
//! # Ok::<(), authz::Error>(())
//! ```

mod engine;
mod error;
mod model;
mod store;
mod types;

#[cfg(feature = "gluesql")]
pub mod gluesql;
#[cfg(all(feature = "postgres", not(target_arch = "wasm32")))]
pub mod postgres;
#[cfg(all(feature = "wasm", target_arch = "wasm32"))]
pub mod wasm;

pub use engine::{
    Checker, CompiledModel, Engine, Limits, TraceEvidence, TraceNode, engine_from_json,
};
pub use error::{Error, Result};
pub use model::{DirectTypeRef, Model, RelationDefinition, Rewrite, TypeDefinition};
pub use store::{MemoryStore, Tuple, TupleStore};

#[cfg(feature = "gluesql")]
pub use gluesql::GlueStore;
pub use types::{
    AccessibleObjectRow, AccessibleSubjectRow, BulkCheckRow, CheckResult, Object,
    RelationshipTuple, Resource, Subject, Trace,
};

pub use sql::SqlApi;

mod sql;
