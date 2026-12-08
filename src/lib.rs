#[cfg(not(target_arch = "wasm32"))]
pub mod adapters;
pub use planrs_auth as auth;
#[cfg(any(target_arch = "wasm32", test))]
pub use planrs_local_graphql as local_graphql;
#[cfg(not(target_arch = "wasm32"))]
pub mod controller;
pub mod crdt;
#[cfg(any(target_arch = "wasm32", test))]
mod expression;
#[cfg(not(target_arch = "wasm32"))]
pub mod oidc;
#[cfg(not(target_arch = "wasm32"))]
pub mod plugins;
#[cfg(not(target_arch = "wasm32"))]
pub mod ports;
#[cfg(any(target_arch = "wasm32", test))]
mod rich_text;
#[cfg(not(target_arch = "wasm32"))]
pub mod seed;
#[cfg(not(target_arch = "wasm32"))]
pub mod telemetry;
pub mod update_skim;
#[cfg(any(target_arch = "wasm32", test))]
pub mod workspace_core;
