//! WebAssembly plugins (DR-0072, `plugins.spec.md`): everything the server
//! needs to trust, read, and run a plugin, without its routes or its
//! database.
//!
//! - [`manifest`] — the manifest a plugin file carries in its custom section
//!   `planrs-plugin`, and checking an installation's settings against it.
//! - [`pack`] — writing a component and its manifest (with the docs of its
//!   WIT) into one plugin file.
//! - [`inspect`] — reading a plugin file: its manifest, its imports, and its
//!   functions typed in the automation language's types.
//! - [`index`] — signed indexes of plugins.
//! - [`secrets`] — encrypting secret settings and keeping them out of logs.
//! - [`egress`] and [`transport`] — which web requests a plugin may send, and
//!   the guarded client that sends them.
//! - [`runtime`] — the Wasmtime sandbox: loading an installation and calling
//!   its functions.
//!
//! The server only: the crate is empty when built for the browser's WASM.

#![cfg(not(target_arch = "wasm32"))]

pub mod egress;
pub mod index;
pub mod inspect;
pub mod manifest;
pub mod pack;
pub mod runtime;
pub mod secrets;
pub mod transport;

mod shape;
mod value;

pub use egress::{Denied, Grant, address_allowed, match_grant, requested_grants};
pub use index::{Index, IndexError, IndexPlugin, IndexVersion, verify_index};
pub use inspect::{Inspected, inspect, sha256_hex};
pub use manifest::{
    Manifest, ManifestError, Setting, SettingKind, SettingProblem, check_settings, read_manifest,
    settings_with_defaults,
};
pub use pack::{PackError, pack};
pub use runtime::{
    CallContext, CallOutcome, Limits, LoadError, LoadSpec, LoadStep, Loaded, LogLevel, LogLine,
    LogSource, Runtime,
};
pub use secrets::{SecretKey, redact};
pub use transport::{
    GuardedTransport, HttpFailure, HttpMethod, HttpRequest, HttpResponse, Transport,
    TransportLimits,
};
pub use url::Url;
