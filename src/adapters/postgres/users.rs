use chrono::{DateTime, Utc};

use super::{
    PostgresRepository, another_administrator_remains, column, ensure_admin_group_grant,
    lock_administrators, refuse_last_administrator,
    rows::{invitation_from_row, user_from_row, user_summary_from_row},
    user_write_error,
};
use crate::{
    auth::ADMIN_GROUP,
    ports::repository::{
        GroupDeletion, GroupSummary, Invitation, InvitationId, InvitationRepository,
        OnboardingRepository, RepositoryError, RepositoryResult, SessionRepository, User, UserId,
        UserProfile, UserRepository, UserSummary, normalize_groups,
    },
};
macro_rules! user_columns {
    () => {
        "account.id, account.username, account.password_hash, \
         COALESCE(ARRAY(SELECT ug.group_name FROM user_groups ug \
                        WHERE ug.user_id = account.id ORDER BY ug.group_name COLLATE \"C\" ASC), \
                  ARRAY[]::TEXT[]) AS groups, \
         account.first_name, account.last_name, account.avatar_url"
    };
}
macro_rules! invitation_columns {
    () => {
        "inv.id, \
         COALESCE(ARRAY(SELECT ig.group_name FROM invitation_groups ig \
                        WHERE ig.invitation_id = inv.id ORDER BY ig.group_name COLLATE \"C\" ASC), \
                  ARRAY[]::TEXT[]) AS groups, \
         inv.username, inv.username_pinned, inv.created_by, inv.created_at, inv.expires_at, \
         inv.used_at, inv.used_by, inv.revoked_at, inv.archived_at"
    };
}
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
        return Err(RepositoryError::IdentityTaken);
    }
    Ok(())
}
async fn insert_user(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user: &User,
) -> Result<(), sqlx::Error> {
    let groups = normalize_groups(&user.groups);
    sqlx::query(
        "INSERT INTO users (id, username, password_hash, first_name, last_name, avatar_url) \
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(user.id.as_uuid())
    .bind(&user.username)
    .bind(&user.password_hash)
    .bind(user.profile.first_name.as_deref())
    .bind(user.profile.last_name.as_deref())
    .bind(user.profile.avatar_url.as_deref())
    .execute(&mut **transaction)
    .await?;
    if !groups.is_empty() {
        sqlx::query(
            "INSERT INTO user_groups (user_id, group_name) \
             SELECT $1, group_name FROM unnest($2::text[]) AS group_name \
             ON CONFLICT (user_id, group_name) DO NOTHING",
        )
        .bind(user.id.as_uuid())
        .bind(&groups)
        .execute(&mut **transaction)
        .await?;
    }
    Ok(())
}

#[async_trait::async_trait]
impl UserRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn ensure_group(&self, name: &str) -> RepositoryResult<()> {
        const CONTEXT: &str = "Failed to seed group";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        if name == ADMIN_GROUP {
            lock_administrators(&mut transaction)
                .await
                .map_err(RepositoryError::storage(CONTEXT))?;
        }
        sqlx::query("INSERT INTO groups (name) VALUES ($1) ON CONFLICT DO NOTHING")
            .bind(name)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        if name == ADMIN_GROUP {
            ensure_admin_group_grant(&mut transaction)
                .await
                .map_err(RepositoryError::storage(CONTEXT))?;
        }
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_groups(&self) -> RepositoryResult<Vec<GroupSummary>> {
        let groups = sqlx::query(
            "SELECT name FROM groups \
             ORDER BY CASE name WHEN 'admin' THEN 0 WHEN 'member' THEN 1 ELSE 2 END, \
                      name COLLATE \"C\" ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list groups"))?
        .iter()
        .map(|row| Ok(GroupSummary::new(column::<String>(row, "name")?)))
        .collect::<RepositoryResult<Vec<_>>>()?;
        Ok(groups)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn create_user(&self, user: &User) -> RepositoryResult<()> {
        const CONTEXT: &str = "Failed to create user";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        insert_user(&mut transaction, user)
            .await
            .map_err(user_write_error(CONTEXT))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_user_by_username(&self, username: &str) -> RepositoryResult<Option<User>> {
        let user = sqlx::query(concat!(
            "SELECT ",
            user_columns!(),
            " FROM users account WHERE account.username = $1 AND account.deleted_at IS NULL"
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
            " FROM users account WHERE account.id = $1 AND account.deleted_at IS NULL"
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
            "SELECT account.id, account.username, \
                    COALESCE(ARRAY(SELECT ug.group_name FROM user_groups ug \
                                   WHERE ug.user_id = account.id ORDER BY ug.group_name COLLATE \"C\" ASC), \
                             ARRAY[]::TEXT[]) AS groups, \
                    account.first_name, account.last_name, account.avatar_url \
             FROM users account \
             WHERE account.deleted_at IS NULL ORDER BY account.username ASC",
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
        let groups = normalize_groups(&user.groups);
        let stays_admin = groups.iter().any(|group| group == ADMIN_GROUP);
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        lock_administrators(&mut transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let is_admin: Option<bool> = sqlx::query_scalar(
            "SELECT EXISTS ( \
                 SELECT 1 FROM user_groups ug \
                 WHERE ug.user_id = account.id AND ug.group_name = 'admin' \
             ) \
             FROM users account \
             WHERE account.id = $1 AND account.deleted_at IS NULL",
        )
        .bind(user.id.as_uuid())
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        if let Some(true) = is_admin
            && !stays_admin
            && !another_administrator_remains(&mut transaction, user.id).await?
        {
            return refuse_last_administrator(transaction).await;
        }
        let updated = sqlx::query(
            "UPDATE users SET username = $2 \
             WHERE id = $1 AND deleted_at IS NULL",
        )
        .bind(user.id.as_uuid())
        .bind(&user.username)
        .execute(&mut *transaction)
        .await
        .map_err(user_write_error(CONTEXT))?
        .rows_affected();
        if updated > 0 {
            sqlx::query(
                "DELETE FROM user_groups \
                 WHERE user_id = $1 AND NOT (group_name = ANY($2::text[]))",
            )
            .bind(user.id.as_uuid())
            .bind(&groups)
            .execute(&mut *transaction)
            .await
            .map_err(user_write_error(CONTEXT))?;
            if !groups.is_empty() {
                sqlx::query(
                    "INSERT INTO user_groups (user_id, group_name) \
                     SELECT $1, group_name FROM unnest($2::text[]) AS group_name \
                     ON CONFLICT (user_id, group_name) DO NOTHING",
                )
                .bind(user.id.as_uuid())
                .bind(&groups)
                .execute(&mut *transaction)
                .await
                .map_err(user_write_error(CONTEXT))?;
            }
        }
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
            "SELECT EXISTS ( \
                 SELECT 1 FROM user_groups ug \
                 WHERE ug.user_id = account.id AND ug.group_name = 'admin' \
             ) \
             FROM users account \
             WHERE account.id = $1 AND account.deleted_at IS NULL",
        )
        .bind(id.as_uuid())
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        let Some(is_admin) = is_admin else {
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
    async fn create_group(&self, name: &str) -> RepositoryResult<bool> {
        const CONTEXT: &str = "Failed to create a group";
        let created = sqlx::query("INSERT INTO groups (name) VALUES ($1) ON CONFLICT DO NOTHING")
            .bind(name)
            .execute(&self.pool)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?
            .rows_affected()
            > 0;
        Ok(created)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_group(&self, name: &str) -> RepositoryResult<GroupDeletion> {
        const CONTEXT: &str = "Failed to delete a group";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        lock_administrators(&mut transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let exists = sqlx::query("SELECT name FROM groups WHERE name = $1 FOR UPDATE")
            .bind(name)
            .fetch_optional(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?
            .is_some();
        if !exists {
            return Ok(GroupDeletion::NotFound);
        }
        let in_use: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
                 SELECT 1 FROM user_groups ug \
                 JOIN users account ON account.id = ug.user_id \
                 WHERE ug.group_name = $1 AND account.deleted_at IS NULL \
             ) OR EXISTS ( \
                 SELECT 1 FROM invitation_groups ig \
                 JOIN invitations inv ON inv.id = ig.invitation_id \
                 WHERE ig.group_name = $1 \
                   AND inv.used_at IS NULL AND inv.revoked_at IS NULL AND inv.expires_at > now() \
             )",
        )
        .bind(name)
        .fetch_one(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        if in_use {
            return Ok(GroupDeletion::InUse);
        }
        for statement in [
            "INSERT INTO user_groups (user_id, group_name) \
             SELECT ug.user_id, 'member' FROM user_groups ug \
             WHERE ug.group_name = $1 \
               AND NOT EXISTS ( \
                   SELECT 1 FROM user_groups other \
                   WHERE other.user_id = ug.user_id AND other.group_name <> $1 \
               ) \
             ON CONFLICT (user_id, group_name) DO NOTHING",
            "DELETE FROM user_groups WHERE group_name = $1",
            "INSERT INTO invitation_groups (invitation_id, group_name) \
             SELECT ig.invitation_id, 'member' FROM invitation_groups ig \
             WHERE ig.group_name = $1 \
               AND NOT EXISTS ( \
                   SELECT 1 FROM invitation_groups other \
                   WHERE other.invitation_id = ig.invitation_id AND other.group_name <> $1 \
               ) \
             ON CONFLICT (invitation_id, group_name) DO NOTHING",
            "DELETE FROM invitation_groups WHERE group_name = $1",
            "DELETE FROM access_relations WHERE subject_id = 'group:' || $1",
            "DELETE FROM groups WHERE name = $1",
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
        Ok(GroupDeletion::Deleted)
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
        sqlx::query(concat!(
            "SELECT ",
            user_columns!(),
            " FROM user_identities identity \
              JOIN users account ON account.id = identity.user_id \
              WHERE identity.issuer = $1 AND identity.subject = $2 \
                AND account.deleted_at IS NULL"
        ))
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
        insert_user(&mut transaction, user)
            .await
            .map_err(user_write_error(CONTEXT))?;
        insert_identity(&mut transaction, user.id, issuer, subject).await?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_user_favorites(
        &self,
        user_id: UserId,
    ) -> RepositoryResult<Vec<crate::ports::repository::UserFavoriteRecord>> {
        let rows = sqlx::query(
            "SELECT target_type, target_id, position \
             FROM user_favorites \
             WHERE user_id = $1 \
             ORDER BY position ASC, created_at ASC",
        )
        .bind(user_id.as_uuid())
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list user favorites"))?;
        rows.into_iter()
            .map(|row| {
                Ok(crate::ports::repository::UserFavoriteRecord {
                    target_type: column(&row, "target_type")?,
                    target_id: column(&row, "target_id")?,
                    position: column(&row, "position")?,
                })
            })
            .collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn replace_user_favorites(
        &self,
        user_id: UserId,
        favorites: &[crate::ports::repository::UserFavoriteRecord],
    ) -> RepositoryResult<Vec<crate::ports::repository::UserFavoriteRecord>> {
        const CONTEXT: &str = "Failed to save user favorites";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))")
            .bind("user_favorites")
            .bind(user_id.as_uuid().to_string())
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        sqlx::query("DELETE FROM user_favorites WHERE user_id = $1")
            .bind(user_id.as_uuid())
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        if !favorites.is_empty() {
            let types: Vec<&str> = favorites.iter().map(|f| f.target_type.as_str()).collect();
            let ids: Vec<&str> = favorites.iter().map(|f| f.target_id.as_str()).collect();
            let positions: Vec<i32> = favorites.iter().map(|f| f.position).collect();
            sqlx::query(
                "INSERT INTO user_favorites (user_id, target_type, target_id, position) \
                 SELECT $1, entry.target_type, entry.target_id, entry.position \
                 FROM unnest($2::text[], $3::text[], $4::integer[]) \
                      AS entry(target_type, target_id, position)",
            )
            .bind(user_id.as_uuid())
            .bind(&types)
            .bind(&ids)
            .bind(&positions)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        }
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        Ok(favorites.to_vec())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_user_view_preferences(
        &self,
        user_id: UserId,
    ) -> RepositoryResult<Vec<crate::ports::repository::UserViewPreferenceRecord>> {
        let rows = sqlx::query(
            "SELECT scope_key, view_mode, sort_by, sort_dir, group_by \
             FROM user_view_preferences \
             WHERE user_id = $1 \
             ORDER BY scope_key ASC",
        )
        .bind(user_id.as_uuid())
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list user view preferences",
        ))?;
        rows.into_iter()
            .map(|row| {
                let scope_key: String = column(&row, "scope_key")?;
                let view_mode: String = column(&row, "view_mode")?;
                let sort_by: String = column(&row, "sort_by")?;
                let sort_dir: String = column(&row, "sort_dir")?;
                let group_by: String = column(&row, "group_by")?;
                crate::ports::repository::UserViewPreferenceRecord::validate_parts(
                    &scope_key, &view_mode, &sort_by, &sort_dir, &group_by,
                )
                .map_err(RepositoryError::corrupt(
                    "Stored user view preference is invalid",
                ))
            })
            .collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn set_user_view_preference(
        &self,
        user_id: UserId,
        preference: &crate::ports::repository::UserViewPreferenceRecord,
    ) -> RepositoryResult<crate::ports::repository::UserViewPreferenceRecord> {
        const CONTEXT: &str = "Failed to save user view preference";
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))")
            .bind("user_view_preferences")
            .bind(user_id.as_uuid().to_string())
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
                 SELECT 1 FROM user_view_preferences WHERE user_id = $1 AND scope_key = $2 \
             )",
        )
        .bind(user_id.as_uuid())
        .bind(&preference.scope_key)
        .fetch_one(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        if !exists {
            let count: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM user_view_preferences WHERE user_id = $1")
                    .bind(user_id.as_uuid())
                    .fetch_one(&mut *transaction)
                    .await
                    .map_err(RepositoryError::storage(CONTEXT))?;
            if count >= i64::try_from(planrs_api::MAX_USER_VIEW_PREFERENCES).unwrap_or(500) {
                return Err(RepositoryError::InvalidCommand(format!(
                    "At most {} view preferences may be saved",
                    planrs_api::MAX_USER_VIEW_PREFERENCES
                )));
            }
        }
        sqlx::query(
            "INSERT INTO user_view_preferences \
                 (user_id, scope_key, view_mode, sort_by, sort_dir, group_by, updated_at) \
             VALUES ($1, $2, $3, $4, $5, $6, now()) \
             ON CONFLICT (user_id, scope_key) DO UPDATE SET \
                 view_mode = EXCLUDED.view_mode, \
                 sort_by = EXCLUDED.sort_by, \
                 sort_dir = EXCLUDED.sort_dir, \
                 group_by = EXCLUDED.group_by, \
                 updated_at = now()",
        )
        .bind(user_id.as_uuid())
        .bind(&preference.scope_key)
        .bind(preference.view_mode.as_str())
        .bind(preference.sort_by.as_str())
        .bind(preference.sort_dir.as_str())
        .bind(preference.group_by.as_str())
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        Ok(preference.clone())
    }
}

#[async_trait::async_trait]
impl OnboardingRepository for PostgresRepository {
    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn is_onboarding_complete(&self) -> RepositoryResult<bool> {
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
    async fn create_first_account(
        &self,
        user: &User,
        identity: Option<(&str, &str)>,
    ) -> RepositoryResult<bool> {
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start onboarding transaction",
        ))?;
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
        insert_user(&mut transaction, user)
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
        groups: &[String],
        username: Option<&str>,
        username_pinned: bool,
        created_by: UserId,
        expires_at: DateTime<Utc>,
    ) -> RepositoryResult<Invitation> {
        const CONTEXT: &str = "Failed to create invitation";
        let groups = normalize_groups(groups);
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let row = sqlx::query(
            "INSERT INTO invitations \
                (id, code_hash, username, username_pinned, created_by, expires_at) \
             VALUES ($1, $2, $3, $4, $5, $6) \
             RETURNING id, ARRAY[]::TEXT[] AS groups, username, username_pinned, created_by, \
                       created_at, expires_at, used_at, used_by, revoked_at, archived_at",
        )
        .bind(id.as_uuid())
        .bind(code_hash)
        .bind(username)
        .bind(username_pinned)
        .bind(created_by.as_uuid())
        .bind(expires_at)
        .fetch_one(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(CONTEXT))?;
        if !groups.is_empty() {
            sqlx::query(
                "INSERT INTO invitation_groups (invitation_id, group_name) \
                 SELECT $1, group_name FROM unnest($2::text[]) AS group_name \
                 ON CONFLICT (invitation_id, group_name) DO NOTHING",
            )
            .bind(id.as_uuid())
            .bind(&groups)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        }
        transaction
            .commit()
            .await
            .map_err(RepositoryError::storage(CONTEXT))?;
        let mut invitation = invitation_from_row(&row)?;
        invitation.groups = groups;
        Ok(invitation)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_invitations(&self) -> RepositoryResult<Vec<Invitation>> {
        let rows = sqlx::query(concat!(
            "SELECT ",
            invitation_columns!(),
            " FROM invitations inv WHERE inv.archived_at IS NULL ORDER BY inv.created_at DESC"
        ))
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
        let row = sqlx::query(concat!(
            "SELECT ",
            invitation_columns!(),
            " FROM invitations inv WHERE inv.code_hash = $1"
        ))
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
            "UPDATE invitations inv SET used_at = now(), used_by = $2 \
             WHERE inv.code_hash = $1 AND inv.used_at IS NULL AND inv.revoked_at IS NULL \
               AND inv.expires_at > now() \
             RETURNING inv.id, \
                       COALESCE(ARRAY(SELECT ig.group_name FROM invitation_groups ig \
                                      WHERE ig.invitation_id = inv.id ORDER BY ig.group_name COLLATE \"C\" ASC), \
                                ARRAY[]::TEXT[]) AS groups, \
                       inv.username, inv.username_pinned, inv.created_by, inv.created_at, \
                       inv.expires_at, inv.used_at, inv.used_by, inv.revoked_at, inv.archived_at",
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
        sqlx::query(concat!(
            "SELECT ",
            user_columns!(),
            " FROM sessions session \
              JOIN users account ON account.id = session.user_id \
              WHERE session.token_hash = $1 AND session.expires_at > now() \
                AND account.deleted_at IS NULL \
                AND session.password_hash = account.password_hash"
        ))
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
