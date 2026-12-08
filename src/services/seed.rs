//! Workspace bootstrap.
//!
//! Holds what a fresh workspace needs before anyone can use it: the baseline
//! roles, the fixed folder keys, and the grants that make the `admin` role an
//! administrator. The server creates no documents. The demo content is created
//! by an administrator from the web client when the workspace is empty
//! (FR-SEED in `web/src/lib/app/workspaceSeed.spec.md`).

use crate::ports::repository::{AccessRepository, RepositoryResult, SubjectId, UserRepository};

/// Root folder key. Every folder key is a path of UUID segments, starting with
/// this fixed workspace root. The access model owns it, since `admin` on the
/// workspace reaches this tree (DR-0039).
pub(crate) const WORKSPACE_FOLDER: &str = crate::auth::WORKSPACE_FOLDER;

/// Baseline roles created by the seed. New roles can be added here without
/// touching the authorization or sharing code.
const SEEDED_ROLES: &[(&str, bool)] = &[("admin", true), ("member", false)];
#[cfg(test)]
pub(crate) const PROJECTS_FOLDER: &str = concat!(
    "0190a000-0000-7000-8000-000000000001",
    "/0190a000-0000-7000-8000-000000000002"
);
#[cfg(test)]
pub(crate) const RESOURCES_FOLDER: &str = concat!(
    "0190a000-0000-7000-8000-000000000001",
    "/0190a000-0000-7000-8000-000000000003"
);

/// Idempotently creates the workspace roles before any user references them.
pub(crate) async fn seed_roles(users: &dyn UserRepository) -> RepositoryResult<()> {
    for (name, is_admin) in SEEDED_ROLES {
        users.ensure_role(name, *is_admin).await?;
    }
    Ok(())
}

/// Gives the `admin` role its level: `admin` on the workspace, the one tuple
/// that carries workspace management and write access to the tree and the
/// index (FR-ACCESS-005, DR-0039). Admins are regular relation subjects,
/// without a code-level bypass. Idempotent.
pub(crate) async fn grant_admin_access(access: &dyn AccessRepository) -> RepositoryResult<()> {
    access
        .set_relation(
            &SubjectId::role("admin"),
            "system",
            crate::auth::WORKSPACE_SYSTEM,
            "admin",
        )
        .await
}
