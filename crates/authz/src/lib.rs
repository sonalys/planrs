#![forbid(unsafe_code)]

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
    CheckMemo, Checker, CompiledModel, Engine, Limits, TraceEvidence, TraceNode, engine_from_json,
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
