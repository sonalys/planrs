//! [`UserRepository`], [`OnboardingRepository`], [`InvitationRepository`], and
//! [`SessionRepository`] on PostgreSQL.

use chrono::{DateTime, Utc};

use super::{
    PostgresRepository, another_administrator_remains, column, lock_administrators,
    refuse_last_administrator,
    rows::{invitation_from_row, user_from_row, user_summary_from_row},
    user_write_error, write_role_level,
};
use crate::ports::repository::{
    Invitation, InvitationId, InvitationRepository, OnboardingRepository, RepositoryError,
    RepositoryResult, RoleDeletion, RoleSummary, SessionRepository, User, UserId, UserProfile,
    UserRepository, UserSummary,
};

/// The columns `user_from_row` reads, as a literal for `concat!`: sqlx only
/// takes literal SQL.
macro_rules! user_columns {
    () => {
        "id, username, password_hash, role, first_name, last_name, avatar_url"
    };
}

/// Links `(issuer, subject)` to `user_id` inside `transaction`. An identity
/// row whose account was soft-deleted is taken over; one held by a live
/// account, or a second identity from `issuer` for the account, is refused
/// with [`RepositoryError::IdentityTaken`].
async fn insert_identity(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: UserId,
    issuer: &str,
    subject: &str,
) -> RepositoryResult<()> {
    const CONTEXT: &str = "Failed to link an identity";
    let linked = sqlx::query(
        "INSERT INTO user_identities (issuer, subject, user_id) VALUES ($1, $2, $3) \
         ON CONFLICT (issuer, subject) DO UPDATE \
             SET user_id = EXCLUDED.user_id, created_at = now() \
             WHERE user_identities.user_id = EXCLUDED.user_id \
                OR EXISTS ( \
                    SELECT 1 FROM users previous \
                    WHERE previous.id = user_identities.user_id \
                      AND previous.deleted_at IS NOT NULL \
                )",
    )
    .bind(issuer)
    .bind(subject)
    .bind(user_id.as_uuid())
    .execute(&mut **transaction)
    .await
    .map_err(user_write_error(CONTEXT))?
    .rows_affected();
    if linked == 0 {
        // The identity belongs to another live account.
        return Err(RepositoryError::IdentityTaken);
    }
    Ok(())
}

/// Inserts an account row with its profile.
async fn insert_user<'e, E>(executor: E, user: &User) -> Result<(), sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    sqlx::query(
        "INSERT INTO users (id, username, password_hash, role, first_name, last_name, avatar_url) \
         VALUES ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(user.id.as_uuid())
    .bind(&user.username)
    .bind(&user.password_hash)
    .bind(&user.role)
    .bind(user.profile.first_name.as_deref())
    .bind(user.profile.last_name.as_deref())
    .bind(user.profile.avatar_url.as_deref())
    .execute(executor)
    .await
    .map(|_| ())
}

#[async_trait::async_trait]
impl UserRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn ensure_role(&self, name: &str, is_admin: bool) -> RepositoryResult<()> {
        const CONTEXT: &str = "Failed to seed role";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        // Changing a level changes who administers the workspace, so it must
        // not land between another change's check and its write.
        lock_administrators(&mut transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        sqlx::query("INSERT INTO roles (name) VALUES ($1) ON CONFLICT DO NOTHING")
            .bind(name)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        write_role_level(&mut transaction, name, is_admin)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_roles(&self) -> RepositoryResult<Vec<RoleSummary>> {
        let roles =
            sqlx::query("SELECT name, is_admin FROM role_levels ORDER BY is_admin DESC, name ASC")
                .fetch_all(&self.pool)
                .await
                .map_err(RepositoryError::storage("Failed to list roles"))?
                .iter()
                .map(|row| {
                    Ok(RoleSummary {
                        name: column(row, "name")?,
                        is_admin: column(row, "is_admin")?,
                    })
                })
                .collect::<RepositoryResult<Vec<_>>>()?;
        Ok(roles)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_user(&self, user: &User) -> RepositoryResult<()> {
        insert_user(&self.pool, user)
            .await
            .map_err(user_write_error("Failed to create user"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_user_by_username(&self, username: &str) -> RepositoryResult<Option<User>> {
        let user = sqlx::query(concat!(
            "SELECT ",
            user_columns!(),
            " FROM users WHERE username = $1 AND deleted_at IS NULL"
        ))
        .bind(username)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to retrieve user"))?
        .map(|row| user_from_row(&row))
        .transpose()?;
        Ok(user)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_user_by_id(&self, id: UserId) -> RepositoryResult<Option<User>> {
        let user = sqlx::query(concat!(
            "SELECT ",
            user_columns!(),
            " FROM users WHERE id = $1 AND deleted_at IS NULL"
        ))
        .bind(id.as_uuid())
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to retrieve user"))?
        .map(|row| user_from_row(&row))
        .transpose()?;
        Ok(user)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_users(&self) -> RepositoryResult<Vec<UserSummary>> {
        let users = sqlx::query(
            "SELECT id, username, role, first_name, last_name, avatar_url FROM users \
             WHERE deleted_at IS NULL ORDER BY username ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list users"))?
        .into_iter()
        .map(|row| user_summary_from_row(&row))
        .collect::<RepositoryResult<Vec<_>>>()?;
        Ok(users)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn update_user(&self, user: &UserSummary) -> RepositoryResult<()> {
        const CONTEXT: &str = "Failed to update user";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        lock_administrators(&mut transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        // Whether the account administers the workspace now, and whether it
        // still will under the new role. An unknown role administers nothing
        // (and the write below fails on its foreign key).
        let row = sqlx::query(
            "SELECT old_role.is_admin AS is_admin, \
                    COALESCE(new_role.is_admin, false) AS stays_admin \
             FROM users account \
             JOIN role_levels old_role ON old_role.name = account.role \
             LEFT JOIN role_levels new_role ON new_role.name = $2 \
             WHERE account.id = $1 AND account.deleted_at IS NULL",
        )
        .bind(user.id.as_uuid())
        .bind(&user.role)
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        if let Some(row) = row
            && column::<bool>(&row, "is_admin")?
            && !column::<bool>(&row, "stays_admin")?
            && !another_administrator_remains(&mut transaction, user.id).await?
        {
            return refuse_last_administrator(transaction).await;
        }
        sqlx::query(
            "UPDATE users SET username = $2, role = $3 \
             WHERE id = $1 AND deleted_at IS NULL",
        )
        .bind(user.id.as_uuid())
        .bind(&user.username)
        .bind(&user.role)
        .execute(&mut *transaction)
        .await
        .map_err(user_write_error(CONTEXT))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn soft_delete_user(&self, id: UserId, actor_id: UserId) -> RepositoryResult<bool> {
        const CONTEXT: &str = "Failed to soft-delete user";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        lock_administrators(&mut transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let is_admin: Option<bool> = sqlx::query_scalar(
            "SELECT account_role.is_admin FROM users account \
             JOIN role_levels account_role ON account_role.name = account.role \
             WHERE account.id = $1 AND account.deleted_at IS NULL",
        )
        .bind(id.as_uuid())
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        let Some(is_admin) = is_admin else {
            // Unknown or already deleted; dropping the transaction ends it.
            return Ok(false);
        };
        if is_admin && !another_administrator_remains(&mut transaction, id).await? {
            return refuse_last_administrator(transaction).await;
        }
        let deleted = sqlx::query(
            "UPDATE users SET deleted_at = now(), deleted_by = $2 \
             WHERE id = $1 AND deleted_at IS NULL",
        )
        .bind(id.as_uuid())
        .bind(actor_id.as_uuid())
        .execute(&mut *transaction)
        .await
        .map(|result| result.rows_affected() > 0)
        .map_err(RepositoryError::storage(CONTEXT))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        Ok(deleted)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_role(&self, name: &str, is_admin: bool) -> RepositoryResult<bool> {
        const CONTEXT: &str = "Failed to create a role";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        lock_administrators(&mut transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let created = sqlx::query("INSERT INTO roles (name) VALUES ($1) ON CONFLICT DO NOTHING")
            .bind(name)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?
            .rows_affected()
            > 0;
        if !created {
            return Ok(false);
        }
        write_role_level(&mut transaction, name, is_admin)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        Ok(true)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn set_role_level(&self, name: &str, is_admin: bool) -> RepositoryResult<bool> {
        const CONTEXT: &str = "Failed to change a role's level";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        lock_administrators(&mut transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let administers: Option<bool> =
            sqlx::query_scalar("SELECT is_admin FROM role_levels WHERE name = $1")
                .bind(name)
                .fetch_optional(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(CONTEXT))?;
        let Some(administers) = administers else {
            return Ok(false);
        };
        if administers && !is_admin {
            // Someone outside this role must still administer.
            let remains: bool = sqlx::query_scalar(
                "SELECT EXISTS ( \
                     SELECT 1 FROM users account \
                     JOIN role_levels account_role ON account_role.name = account.role \
                     WHERE account_role.is_admin AND account.deleted_at IS NULL \
                       AND account.role <> $1 \
                 )",
            )
            .bind(name)
            .fetch_one(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
            let held: bool = sqlx::query_scalar(
                "SELECT EXISTS ( \
                     SELECT 1 FROM users WHERE role = $1 AND deleted_at IS NULL \
                 )",
            )
            .bind(name)
            .fetch_one(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
            if held && !remains {
                return refuse_last_administrator(transaction).await;
            }
        }
        write_role_level(&mut transaction, name, is_admin)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        Ok(true)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_role(&self, name: &str) -> RepositoryResult<RoleDeletion> {
        const CONTEXT: &str = "Failed to delete a role";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        lock_administrators(&mut transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        // Locked, so no account or invitation can take the role meanwhile.
        let exists = sqlx::query("SELECT name FROM roles WHERE name = $1 FOR UPDATE")
            .bind(name)
            .fetch_optional(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?
            .is_some();
        if !exists {
            return Ok(RoleDeletion::NotFound);
        }
        let in_use: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM users WHERE role = $1 AND deleted_at IS NULL) \
                 OR EXISTS ( \
                     SELECT 1 FROM invitations WHERE role = $1 \
                       AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now() \
                 )",
        )
        .bind(name)
        .fetch_one(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        if in_use {
            return Ok(RoleDeletion::InUse);
        }
        for statement in [
            "UPDATE users SET role = 'member' WHERE role = $1",
            "UPDATE invitations SET role = 'member' WHERE role = $1",
            "DELETE FROM access_relations WHERE subject_id = 'role:' || $1",
            "DELETE FROM roles WHERE name = $1",
        ] {
            sqlx::query(statement)
                .bind(name)
                .execute(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(CONTEXT))?;
        }
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        Ok(RoleDeletion::Deleted)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn set_user_profile(&self, id: UserId, profile: &UserProfile) -> RepositoryResult<()> {
        sqlx::query(
            "UPDATE users SET first_name = $2, last_name = $3, avatar_url = $4 \
             WHERE id = $1 AND deleted_at IS NULL",
        )
        .bind(id.as_uuid())
        .bind(profile.first_name.as_deref())
        .bind(profile.last_name.as_deref())
        .bind(profile.avatar_url.as_deref())
        .execute(&self.pool)
        .await
        .map(|_| ())
        .map_err(RepositoryError::storage("Failed to update a profile"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_user_by_identity(
        &self,
        issuer: &str,
        subject: &str,
    ) -> RepositoryResult<Option<User>> {
        sqlx::query(
            "SELECT account.id, account.username, account.password_hash, account.role, \
                    account.first_name, account.last_name, account.avatar_url \
             FROM user_identities identity \
             JOIN users account ON account.id = identity.user_id \
             WHERE identity.issuer = $1 AND identity.subject = $2 \
               AND account.deleted_at IS NULL",
        )
        .bind(issuer)
        .bind(subject)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to find a linked account"))?
        .map(|row| user_from_row(&row))
        .transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn link_identity(&self, id: UserId, issuer: &str, subject: &str) -> RepositoryResult<()> {
        const CONTEXT: &str = "Failed to link an identity";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        // Locked, so the account cannot be deleted before the link commits.
        let live =
            sqlx::query("SELECT id FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE")
                .bind(id.as_uuid())
                .fetch_optional(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(CONTEXT))?
                .is_some();
        if !live {
            return Err(RepositoryError::storage::<&str>(CONTEXT)(
                "the account does not exist",
            ));
        }
        insert_identity(&mut transaction, id, issuer, subject).await?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_user_with_identity(
        &self,
        user: &User,
        issuer: &str,
        subject: &str,
    ) -> RepositoryResult<()> {
        const CONTEXT: &str = "Failed to create a linked account";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        insert_user(&mut *transaction, user)
            .await
            .map_err(user_write_error(CONTEXT))?;
        insert_identity(&mut transaction, user.id, issuer, subject).await?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))
    }
}

#[async_trait::async_trait]
impl OnboardingRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn is_onboarding_complete(&self) -> RepositoryResult<bool> {
        // Any account, including a soft-deleted one, means this workspace was
        // already bootstrapped. Setup must not be re-opened anonymously just
        // because every account was deleted out of band.
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM users)")
            .fetch_one(&self.pool)
            .await
            .map_err(RepositoryError::storage(
                "Failed to check onboarding status",
            ))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_initial_admin(&self, user: &User) -> RepositoryResult<bool> {
        self.create_first_account(user, None).await
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_initial_admin_with_identity(
        &self,
        user: &User,
        issuer: &str,
        subject: &str,
    ) -> RepositoryResult<bool> {
        self.create_first_account(user, Some((issuer, subject)))
            .await
    }
}

impl PostgresRepository {
    /// The first account, and its identity link when it has one, in one
    /// transaction; `false` when the workspace already has an account.
    async fn create_first_account(
        &self,
        user: &User,
        identity: Option<(&str, &str)>,
    ) -> RepositoryResult<bool> {
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start onboarding transaction",
        ))?;
        // Serialize concurrent first-visitor requests. Only one may create the
        // administrator, even when they submit at the same time.
        sqlx::query("SELECT pg_advisory_xact_lock(4242424242)")
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage("Failed to lock onboarding"))?;
        let exists: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM users)")
            .fetch_one(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to check onboarding status",
            ))?;
        if exists {
            transaction
                .rollback()
                .await
                .map_err(RepositoryError::storage("Failed to roll back onboarding"))?;
            return Ok(false);
        }
        insert_user(&mut *transaction, user)
            .await
            .map_err(user_write_error("Failed to create onboarding user"))?;
        if let Some((issuer, subject)) = identity {
            insert_identity(&mut transaction, user.id, issuer, subject).await?;
        }
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage("Failed to commit onboarding"))?;
        Ok(true)
    }
}

#[async_trait::async_trait]
impl InvitationRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_invitation(
        &self,
        id: InvitationId,
        code_hash: &str,
        role: &str,
        username: Option<&str>,
        username_pinned: bool,
        created_by: UserId,
        expires_at: DateTime<Utc>,
    ) -> RepositoryResult<Invitation> {
        let row = sqlx::query(
            "INSERT INTO invitations \
                (id, code_hash, role, username, username_pinned, created_by, expires_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7) \
             RETURNING id, role, username, username_pinned, created_by, created_at, expires_at, \
                       used_at, used_by, revoked_at, archived_at",
        )
        .bind(id.as_uuid())
        .bind(code_hash)
        .bind(role)
        .bind(username)
        .bind(username_pinned)
        .bind(created_by.as_uuid())
        .bind(expires_at)
        .fetch_one(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to create invitation"))?;
        invitation_from_row(&row)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_invitations(&self) -> RepositoryResult<Vec<Invitation>> {
        let rows = sqlx::query(
            "SELECT id, role, username, username_pinned, created_by, created_at, expires_at, \
                    used_at, used_by, revoked_at, archived_at \
             FROM invitations WHERE archived_at IS NULL ORDER BY created_at DESC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list invitations"))?;
        rows.iter().map(invitation_from_row).collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn find_invitation_by_code(
        &self,
        code_hash: &str,
    ) -> RepositoryResult<Option<Invitation>> {
        let row = sqlx::query(
            "SELECT id, role, username, username_pinned, created_by, created_at, expires_at, \
                    used_at, used_by, revoked_at, archived_at \
             FROM invitations WHERE code_hash = $1",
        )
        .bind(code_hash)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to load invitation"))?;
        row.as_ref().map(invitation_from_row).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn consume_invitation(
        &self,
        code_hash: &str,
        user_id: UserId,
    ) -> RepositoryResult<Option<Invitation>> {
        let row = sqlx::query(
            "UPDATE invitations SET used_at = now(), used_by = $2 \
             WHERE code_hash = $1 AND used_at IS NULL AND revoked_at IS NULL \
               AND expires_at > now() \
             RETURNING id, role, username, username_pinned, created_by, created_at, expires_at, \
                       used_at, used_by, revoked_at, archived_at",
        )
        .bind(code_hash)
        .bind(user_id.as_uuid())
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to consume invitation"))?;
        row.as_ref().map(invitation_from_row).transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn revoke_invitation(&self, id: InvitationId) -> RepositoryResult<bool> {
        sqlx::query(
            "UPDATE invitations SET revoked_at = now() \
             WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL \
               AND expires_at > now()",
        )
        .bind(id.as_uuid())
        .execute(&self.pool)
        .await
        .map(|result| result.rows_affected() > 0)
        .map_err(RepositoryError::storage("Failed to revoke invitation"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn archive_invitation(&self, id: InvitationId) -> RepositoryResult<bool> {
        sqlx::query(
            "UPDATE invitations SET archived_at = now() \
             WHERE id = $1 AND archived_at IS NULL",
        )
        .bind(id.as_uuid())
        .execute(&self.pool)
        .await
        .map(|result| result.rows_affected() > 0)
        .map_err(RepositoryError::storage("Failed to archive invitation"))
    }
}

#[async_trait::async_trait]
impl SessionRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_session(
        &self,
        token_hash: &str,
        user_id: UserId,
        password_hash: &str,
    ) -> RepositoryResult<()> {
        sqlx::query(
            "INSERT INTO sessions (token_hash, user_id, password_hash, expires_at) \
             VALUES ($1, $2, $3, now() + interval '30 days')",
        )
        .bind(token_hash)
        .bind(user_id.as_uuid())
        .bind(password_hash)
        .execute(&self.pool)
        .await
        .map(|_| ())
        .map_err(RepositoryError::storage("Failed to create session"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn change_password(
        &self,
        user_id: UserId,
        password_hash: &str,
        keep_session: Option<&str>,
    ) -> RepositoryResult<bool> {
        const CONTEXT: &str = "Failed to change password";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let changed =
            sqlx::query("UPDATE users SET password_hash = $2 WHERE id = $1 AND deleted_at IS NULL")
                .bind(user_id.as_uuid())
                .bind(password_hash)
                .execute(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(CONTEXT))?
                .rows_affected()
                > 0;
        if !changed {
            transaction
                .rollback()
                .await
                .map_err(RepositoryError::storage(CONTEXT))?;
            return Ok(false);
        }
        if let Some(token_hash) = keep_session {
            sqlx::query(
                "UPDATE sessions SET password_hash = $2 WHERE token_hash = $3 AND user_id = $1",
            )
            .bind(user_id.as_uuid())
            .bind(password_hash)
            .bind(token_hash)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        }
        // The other sessions would be refused anyway; ending them here keeps
        // the table from holding them until the purge.
        sqlx::query("DELETE FROM sessions WHERE user_id = $1 AND token_hash IS DISTINCT FROM $2")
            .bind(user_id.as_uuid())
            .bind(keep_session)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        Ok(true)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_session_user(&self, token_hash: &str) -> RepositoryResult<Option<User>> {
        sqlx::query(
            "SELECT account.id, account.username, account.password_hash, account.role, \
                    account.first_name, account.last_name, account.avatar_url \
             FROM sessions session \
             JOIN users account ON account.id = session.user_id \
             WHERE session.token_hash = $1 AND session.expires_at > now() \
               AND account.deleted_at IS NULL \
               AND session.password_hash = account.password_hash",
        )
        .bind(token_hash)
        .fetch_optional(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to recover session"))?
        .map(|row| user_from_row(&row))
        .transpose()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_session(&self, token_hash: &str) -> RepositoryResult<bool> {
        sqlx::query("DELETE FROM sessions WHERE token_hash = $1")
            .bind(token_hash)
            .execute(&self.pool)
            .await
            .map(|result| result.rows_affected() > 0)
            .map_err(RepositoryError::storage("Failed to delete session"))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_user_sessions(&self, user_id: UserId) -> RepositoryResult<u64> {
        sqlx::query("DELETE FROM sessions WHERE user_id = $1")
            .bind(user_id.as_uuid())
            .execute(&self.pool)
            .await
            .map(|result| result.rows_affected())
            .map_err(RepositoryError::storage(
                "Failed to invalidate user sessions",
            ))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn purge_expired_sessions(&self) -> RepositoryResult<u64> {
        // A soft-deleted account keeps a session of its current hash until it
        // expires or is revoked; `get_session_user` refuses it meanwhile.
        sqlx::query(
            "DELETE FROM sessions session USING users account \
             WHERE account.id = session.user_id \
               AND (session.expires_at <= now() \
                    OR session.password_hash <> account.password_hash)",
        )
        .execute(&self.pool)
        .await
        .map(|result| result.rows_affected())
        .map_err(RepositoryError::storage("Failed to purge expired sessions"))
    }
}
