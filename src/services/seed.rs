use crate::{
    auth::{ADMIN_GROUP, MEMBER_GROUP},
    ports::repository::{AccessRepository, RepositoryResult, SubjectId, UserRepository},
};
pub(crate) const WORKSPACE_FOLDER: &str = crate::auth::WORKSPACE_FOLDER;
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
pub(crate) async fn seed_groups(users: &dyn UserRepository) -> RepositoryResult<()> {
    for name in SEEDED_GROUPS {
        users.ensure_group(name).await?;
    }
    Ok(())
}
#[cfg(test)]
pub(crate) async fn seed_roles(users: &dyn UserRepository) -> RepositoryResult<()> {
    seed_groups(users).await
}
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
