//! WebAssembly plugins (DR-0072, DR-0084, `plugins.spec.md`): everything the
//! server needs to trust, read, diff, and run a plugin, without its routes or
//! its database.
//!
//! - [`manifest`] — the manifest a plugin file carries in its custom section
//!   `planrs-plugin`, bundled icon and capability validation, and checking an
//!   installation's settings against it.
//! - [`pack`] — writing a component and its manifest (with the docs of its
//!   WIT and bundled icon) into one plugin file.
//! - [`inspect`] — reading a plugin file: its manifest, its imports, and its
//!   functions typed in the automation language's types.
//! - [`index`] — format-v2 store indexes and per-plugin developer ed25519
//!   artifact signatures.
//! - [`compat`] — compatibility and breaking-change diffing between an
//!   installed plugin and a candidate update.
//! - [`version`] — semantic version comparison helpers.
//! - [`secrets`] — encrypting secret settings and keeping them out of logs.
//! - [`egress`] and [`transport`] — which web requests a plugin may send, and
//!   the guarded client that sends them.
//! - [`runtime`] — the Wasmtime sandbox: loading an installation and calling
//!   its functions.
//!
//! Server only (DR-0081).

pub mod compat;
pub mod egress;
pub mod index;
pub mod inspect;
pub mod manifest;
pub mod pack;
pub mod runtime;
pub mod secrets;
pub mod transport;
pub mod version;

mod shape;
mod value;

pub use compat::{
    CandidateSnapshot, ChangeCategory, ChangeSeverity, CompatibilityChange, CompatibilityReport,
    InstalledSnapshot, diff_installation,
};
pub use egress::{Denied, Grant, address_allowed, match_grant, requested_grants};
pub use index::{
    Index, IndexError, IndexPlugin, IndexVersion, key_fingerprint, sign_artifact, verify_artifact,
};
pub use inspect::{Inspected, inspect, sha256_hex};
pub use manifest::{
    BackgroundRequest, MAX_ICON_BYTES, Manifest, ManifestError, Setting, SettingKind,
    SettingProblem, TriggerDocs, check_settings, encode_icon_file, read_manifest,
    settings_with_defaults, validate_capability, validate_icon_data_uri,
};
pub use pack::{PackError, pack, pack_with_dir};
pub use runtime::{
    BackgroundExit, BackgroundHost, CallContext, CallOutcome, DEFAULT_BACKGROUND_EVENTS_PER_MINUTE,
    DEFAULT_BACKGROUND_REQUESTS_PER_MINUTE, DEFAULT_MIN_BACKGROUND_SLEEP, EmittedTrigger, Limits,
    LoadError, LoadSpec, LoadStep, Loaded, LogLevel, LogLine, LogSource,
    MAX_BACKGROUND_EVENTS_PER_MINUTE, MAX_BACKGROUND_REQUESTS_PER_MINUTE, Runtime,
    TriggerSubscription,
};
pub use secrets::{SecretKey, redact};
pub use transport::{
    GuardedTransport, HttpFailure, HttpMethod, HttpRequest, HttpResponse, Transport,
    TransportLimits,
};
pub use url::Url;
