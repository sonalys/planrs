//! Server application services sitting between thin transport handlers
//! (`controller`) and pure persistence/egress ports (`ports`) (DR-0082).

pub(crate) mod documents;
pub mod oidc;
pub mod onboarding;
pub(crate) mod password;
pub mod planning;
pub mod plugins;
pub(crate) mod seed;
pub mod themes;
pub(crate) mod workspace;
