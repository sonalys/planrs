//! Workspace bootstrap.
//!
//! Holds what a fresh workspace needs before anyone can use it: the baseline
//! groups, the fixed folder keys, and the grant that makes the built-in
//! `admin` group an administrator. The server creates no documents. The demo
//! content is created by an administrator from the web client when the
//! workspace is empty (FR-SEED in `web/src/lib/app/workspace/workspaceSeed.spec.md`).

use crate::{
    auth::{ADMIN_GROUP, MEMBER_GROUP},
    ports::repository::{AccessRepository, RepositoryResult, SubjectId, UserRepository},
};

/// Root folder key. Every folder key is a path of UUID segments, starting with
/// this fixed workspace root. The access model owns it, since `admin` on the
/// workspace reaches this tree (DR-0094).
pub(crate) const WORKSPACE_FOLDER: &str = crate::auth::WORKSPACE_FOLDER;

/// Baseline built-in groups created by the seed (`FR-WORKSPACE-006`, DR-0094).
const SEEDED_GROUPS: &[&str] = &[ADMIN_GROUP, MEMBER_GROUP];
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

/// Idempotently creates the built-in workspace groups before any user
/// references them.
pub(crate) async fn seed_groups(users: &dyn UserRepository) -> RepositoryResult<()> {
    for name in SEEDED_GROUPS {
        users.ensure_group(name).await?;
    }
    Ok(())
}

/// Compatibility shim for untouched plugin test modules.
#[cfg(test)]
pub(crate) async fn seed_roles(users: &dyn UserRepository) -> RepositoryResult<()> {
    seed_groups(users).await
}

/// Gives the built-in `admin` group `admin` on the workspace, the one tuple
/// that carries workspace management and write access to the tree and the
/// index (FR-ACCESS-005, DR-0094). Admins are regular relation subjects,
/// without a code-level bypass. Idempotent.
pub(crate) async fn grant_admin_access(access: &dyn AccessRepository) -> RepositoryResult<()> {
    access
        .set_relation(
            &SubjectId::group(ADMIN_GROUP),
            "system",
            crate::auth::WORKSPACE_SYSTEM,
            "admin",
        )
        .await
}
