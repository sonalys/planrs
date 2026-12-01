//! Workspace bootstrap.
//!
//! Holds what a fresh workspace needs before anyone can use it: the baseline
//! roles, the fixed folder keys, and the grants that make the `admin` role an
//! administrator. The server creates no documents. The demo content is created
//! by an administrator from the web client when the workspace is empty
//! (FR-SEED in `web/src/lib/app/workspaceSeed.spec.md`).

use crate::ports::repository::{AccessRepository, RepositoryResult, SubjectId, UserRepository};

/// Root folder key. Every folder key is a path of UUID segments, starting with
/// this fixed workspace root.
pub const WORKSPACE_FOLDER: &str = "0190a000-0000-7000-8000-000000000001";

/// Baseline roles created by the seed. New roles can be added here without
/// touching the authorization or sharing code.
const SEEDED_ROLES: &[(&str, bool)] = &[("admin", true), ("member", false)];
pub const PROJECTS_FOLDER: &str = concat!(
    "0190a000-0000-7000-8000-000000000001",
    "/0190a000-0000-7000-8000-000000000002"
);
pub const RESOURCES_FOLDER: &str = concat!(
    "0190a000-0000-7000-8000-000000000001",
    "/0190a000-0000-7000-8000-000000000003"
);

/// Idempotently creates the workspace roles before any user references them.
pub async fn seed_roles(users: &dyn UserRepository) -> RepositoryResult<()> {
    for (name, is_admin) in SEEDED_ROLES {
        users.ensure_role(name, *is_admin).await?;
    }
    Ok(())
}

/// Grants the `admin` role workspace administration and editor access to
/// the workspace root. Admins are regular relation subjects: the system
/// tuple carries workspace management, the folder grant gives content
/// access without a code-level admin bypass. Idempotent.
pub async fn grant_admin_access(access: &dyn AccessRepository) -> RepositoryResult<()> {
    let admin = SubjectId::role("admin");
    access
        .set_relation(&admin, "system", crate::auth::WORKSPACE_SYSTEM, "admin")
        .await?;
    access
        .set_relation(&admin, "folder", WORKSPACE_FOLDER, "editor")
        .await?;
    Ok(())
}
