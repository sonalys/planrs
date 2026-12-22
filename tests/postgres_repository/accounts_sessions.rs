use chrono::Utc;
use planrs::{
    adapters::postgres::PostgresRepository,
    ports::repository::{
        AccessRepository, GroupDeletion, InvitationId, InvitationRepository, RepositoryError,
        SessionRepository, SubjectId, User, UserId, UserProfile, UserRepository,
    },
};
use sqlx::PgPool;

use super::harness::with_database;

fn member(username: &str) -> User {
    User::new(username.to_string(), "not-a-real-hash".to_string())
}

#[tokio::test]
async fn sessions_resolve_expire_and_are_revoked() {
    with_database(|database| async move {
        let repository = &database.repository;
        repository.ensure_group("member").await.unwrap();
        let alice = member("alice");
        let bob = member("bob");
        repository.create_user(&alice).await.unwrap();
        repository.create_user(&bob).await.unwrap();
        for (token, user) in [
            ("alice-1", &alice),
            ("alice-2", &alice),
            ("alice-old", &alice),
            ("bob-1", &bob),
            ("bob-old", &bob),
        ] {
            repository
                .create_session(token, user.id, &user.password_hash)
                .await
                .unwrap();
        }
        assert!(
            repository
                .create_session("alice-1", bob.id, &bob.password_hash)
                .await
                .is_err()
        );
        sqlx::query(
            "UPDATE sessions SET expires_at = now() - interval '1 second' \
             WHERE token_hash = ANY($1)",
        )
        .bind(vec!["alice-old", "bob-old"])
        .execute(&database.pool)
        .await
        .unwrap();
        let stored = async || -> Vec<String> {
            sqlx::query_scalar("SELECT token_hash FROM sessions ORDER BY token_hash")
                .fetch_all(&database.pool)
                .await
                .unwrap()
        };
        let user = repository
            .get_session_user("alice-1")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            (user.id, user.username, user.password_hash, user.groups),
            (
                alice.id,
                alice.username.clone(),
                alice.password_hash.clone(),
                alice.groups.clone()
            )
        );
        assert!(
            repository
                .get_session_user("nobody")
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            repository
                .get_session_user("alice-old")
                .await
                .unwrap()
                .is_none()
        );
        assert!(repository.delete_session("alice-1").await.unwrap());
        assert!(!repository.delete_session("alice-1").await.unwrap());
        assert!(
            repository
                .get_session_user("alice-1")
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(
            repository
                .get_session_user("alice-2")
                .await
                .unwrap()
                .map(|user| user.id),
            Some(alice.id)
        );
        assert_eq!(repository.purge_expired_sessions().await.unwrap(), 2);
        assert_eq!(repository.purge_expired_sessions().await.unwrap(), 0);
        assert_eq!(stored().await, ["alice-2", "bob-1"]);
        assert!(repository.soft_delete_user(bob.id, alice.id).await.unwrap());
        assert!(
            repository
                .get_session_user("bob-1")
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(stored().await, ["alice-2", "bob-1"]);
        assert_eq!(repository.delete_user_sessions(bob.id).await.unwrap(), 1);
        assert_eq!(stored().await, ["alice-2"]);
    })
    .await;
}
async fn stored_sessions(pool: &PgPool) -> Vec<String> {
    sqlx::query_scalar("SELECT token_hash FROM sessions ORDER BY token_hash")
        .fetch_all(pool)
        .await
        .unwrap()
}
async fn session_user(repository: &PostgresRepository, token_hash: &str) -> Option<UserId> {
    repository
        .get_session_user(token_hash)
        .await
        .unwrap()
        .map(|user| user.id)
}
#[tokio::test]
async fn a_new_password_hash_ends_the_sessions_made_before_it() {
    with_database(|database| async move {
        let repository = &database.repository;
        repository.ensure_group("member").await.unwrap();
        let mut alice = member("alice");
        let bob = member("bob");
        repository.create_user(&alice).await.unwrap();
        repository.create_user(&bob).await.unwrap();
        for (token, user) in [("alice-1", &alice), ("alice-2", &alice), ("bob-1", &bob)] {
            repository
                .create_session(token, user.id, &user.password_hash)
                .await
                .unwrap();
        }
        repository
            .create_session("alice-stale", alice.id, "an-older-hash")
            .await
            .unwrap();
        assert_eq!(session_user(repository, "alice-stale").await, None);
        assert_eq!(session_user(repository, "alice-1").await, Some(alice.id));

        let old_hash = alice.password_hash.clone();
        alice.password_hash = "another-hash".to_string();
        assert!(
            repository
                .change_password(alice.id, &alice.password_hash, None)
                .await
                .unwrap()
        );
        repository
            .create_session("alice-late", alice.id, &old_hash)
            .await
            .unwrap();
        for token in ["alice-1", "alice-2", "alice-stale", "alice-late"] {
            assert_eq!(session_user(repository, token).await, None, "{token}");
        }
        assert_eq!(session_user(repository, "bob-1").await, Some(bob.id));
        repository
            .create_session("alice-3", alice.id, &alice.password_hash)
            .await
            .unwrap();
        assert_eq!(session_user(repository, "alice-3").await, Some(alice.id));
        repository
            .create_session("bob-old", bob.id, &bob.password_hash)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE sessions SET expires_at = now() - interval '1 second' \
             WHERE token_hash = 'bob-old'",
        )
        .execute(&database.pool)
        .await
        .unwrap();
        assert_eq!(repository.purge_expired_sessions().await.unwrap(), 2);
        assert_eq!(stored_sessions(&database.pool).await, ["alice-3", "bob-1"]);
        assert!(repository.soft_delete_user(bob.id, alice.id).await.unwrap());
        assert_eq!(session_user(repository, "bob-1").await, None);
        assert_eq!(repository.purge_expired_sessions().await.unwrap(), 0);
        assert_eq!(stored_sessions(&database.pool).await, ["alice-3", "bob-1"]);
    })
    .await;
}
#[tokio::test]
async fn a_stale_profile_write_keeps_a_changed_password() {
    with_database(|database| async move {
        let repository = &database.repository;
        repository.ensure_group("member").await.unwrap();
        let alice = member("alice");
        repository.create_user(&alice).await.unwrap();
        repository
            .create_session("alice-1", alice.id, &alice.password_hash)
            .await
            .unwrap();
        let mut stale = alice.summary();
        assert!(
            repository
                .change_password(alice.id, "new-hash", None)
                .await
                .unwrap()
        );
        stale.username = "alice-renamed".to_string();
        repository.update_user(&stale).await.unwrap();

        let stored = repository.get_user_by_id(alice.id).await.unwrap().unwrap();
        assert_eq!(
            (stored.username.as_str(), stored.password_hash.as_str()),
            ("alice-renamed", "new-hash")
        );
        assert_eq!(session_user(repository, "alice-1").await, None);
    })
    .await;
}
#[tokio::test]
async fn a_password_change_keeps_only_the_session_that_made_it() {
    with_database(|database| async move {
        let repository = &database.repository;
        repository.ensure_group("member").await.unwrap();
        let alice = member("alice");
        let bob = member("bob");
        repository.create_user(&alice).await.unwrap();
        repository.create_user(&bob).await.unwrap();
        for (token, user) in [
            ("alice-1", &alice),
            ("alice-2", &alice),
            ("alice-3", &alice),
            ("bob-1", &bob),
        ] {
            repository
                .create_session(token, user.id, &user.password_hash)
                .await
                .unwrap();
        }

        assert!(
            repository
                .change_password(alice.id, "new-hash", Some("alice-2"))
                .await
                .unwrap()
        );
        let kept = repository
            .get_session_user("alice-2")
            .await
            .unwrap()
            .expect("the kept session is valid");
        assert_eq!(
            (kept.id, kept.password_hash.as_str()),
            (alice.id, "new-hash")
        );
        for token in ["alice-1", "alice-3"] {
            assert_eq!(session_user(repository, token).await, None, "{token}");
        }
        assert_eq!(session_user(repository, "bob-1").await, Some(bob.id));
        assert_eq!(stored_sessions(&database.pool).await, ["alice-2", "bob-1"]);
        assert!(
            repository
                .change_password(alice.id, "newer-hash", Some("bob-1"))
                .await
                .unwrap()
        );
        assert_eq!(session_user(repository, "bob-1").await, Some(bob.id));
        assert_eq!(stored_sessions(&database.pool).await, ["bob-1"]);
        repository
            .create_session("alice-4", alice.id, "newer-hash")
            .await
            .unwrap();
        assert_eq!(session_user(repository, "alice-4").await, Some(alice.id));
        assert!(
            repository
                .change_password(alice.id, "newest-hash", None)
                .await
                .unwrap()
        );
        assert_eq!(stored_sessions(&database.pool).await, ["bob-1"]);
        assert_eq!(
            repository
                .get_user_by_id(alice.id)
                .await
                .unwrap()
                .unwrap()
                .password_hash,
            "newest-hash"
        );
        assert!(
            !repository
                .change_password(UserId::new(), "any-hash", None)
                .await
                .unwrap()
        );
        assert!(repository.soft_delete_user(bob.id, alice.id).await.unwrap());
        assert!(
            !repository
                .change_password(bob.id, "any-hash", Some("bob-1"))
                .await
                .unwrap()
        );
        let bob_hash: String = sqlx::query_scalar("SELECT password_hash FROM users WHERE id = $1")
            .bind(bob.id.as_uuid())
            .fetch_one(&database.pool)
            .await
            .unwrap();
        assert_eq!(bob_hash, bob.password_hash);
        assert_eq!(stored_sessions(&database.pool).await, ["bob-1"]);
    })
    .await;
}

fn account(username: &str, groups: &[&str]) -> User {
    member(username).with_groups(groups.iter().copied())
}
async fn seed_groups(repository: &PostgresRepository) {
    for group in ["admin", "member"] {
        repository.ensure_group(group).await.unwrap();
    }
}
async fn username_and_groups(repository: &PostgresRepository, id: UserId) -> (String, Vec<String>) {
    let user = repository
        .get_user_by_id(id)
        .await
        .unwrap()
        .expect("a live account");
    (user.username, user.groups)
}
#[tokio::test]
async fn the_last_administrator_cannot_be_demoted_or_deleted() {
    with_database(|database| async move {
        let repository = &database.repository;
        seed_groups(repository).await;
        repository.ensure_group("engineering").await.unwrap();
        let ada = account("ada", &["admin", "engineering"]);
        let bob = account("bob", &["member"]);
        repository.create_user(&ada).await.unwrap();
        repository.create_user(&bob).await.unwrap();
        let demoted = User {
            username: "ada-renamed".to_string(),
            groups: vec!["member".to_string(), "engineering".to_string()],
            ..ada.clone()
        };
        assert!(matches!(
            repository.update_user(&demoted.summary()).await,
            Err(RepositoryError::LastAdministrator)
        ));
        assert_eq!(
            username_and_groups(repository, ada.id).await,
            (
                "ada".to_string(),
                vec!["admin".to_string(), "engineering".to_string()]
            )
        );
        assert!(matches!(
            repository.soft_delete_user(ada.id, ada.id).await,
            Err(RepositoryError::LastAdministrator)
        ));
        assert!(repository.get_user_by_id(ada.id).await.unwrap().is_some());
        let updated_ada = User {
            username: "ada-lead".to_string(),
            groups: vec!["admin".to_string(), "member".to_string()],
            ..ada.clone()
        };
        repository
            .update_user(&updated_ada.summary())
            .await
            .unwrap();
        assert_eq!(
            username_and_groups(repository, ada.id).await,
            (
                "ada-lead".to_string(),
                vec!["admin".to_string(), "member".to_string()]
            )
        );
        let promoted = User {
            groups: vec!["admin".to_string(), "member".to_string()],
            ..bob.clone()
        };
        repository.update_user(&promoted.summary()).await.unwrap();
        repository
            .update_user(
                &User {
                    groups: vec!["member".to_string()],
                    ..updated_ada.clone()
                }
                .summary(),
            )
            .await
            .unwrap();
        assert!(matches!(
            repository.update_user(&bob.summary()).await,
            Err(RepositoryError::LastAdministrator)
        ));
        let carol = account("carol", &["admin"]);
        repository.create_user(&carol).await.unwrap();
        assert!(repository.soft_delete_user(carol.id, bob.id).await.unwrap());
        assert!(matches!(
            repository.update_user(&bob.summary()).await,
            Err(RepositoryError::LastAdministrator)
        ));
        assert!(matches!(
            repository.soft_delete_user(bob.id, bob.id).await,
            Err(RepositoryError::LastAdministrator)
        ));
        assert_eq!(
            username_and_groups(repository, bob.id).await.1,
            vec!["admin".to_string(), "member".to_string()]
        );
        assert!(repository.soft_delete_user(ada.id, bob.id).await.unwrap());
        assert!(!repository.soft_delete_user(ada.id, bob.id).await.unwrap());
        assert!(!repository.soft_delete_user(carol.id, bob.id).await.unwrap());
        assert!(
            !repository
                .soft_delete_user(UserId::new(), bob.id)
                .await
                .unwrap()
        );
    })
    .await;
}
async fn hold_administrators_lock(
    pool: &PgPool,
) -> (sqlx::Transaction<'static, sqlx::Postgres>, i32) {
    let mut holder = pool.begin().await.unwrap();
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *holder)
        .await
        .unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(PostgresRepository::ADMINISTRATORS_LOCK_KEY)
        .execute(&mut *holder)
        .await
        .unwrap();
    (holder, pid)
}
#[tokio::test]
async fn administrators_removing_each_other_at_once_leave_one() {
    with_database(|database| async move {
        let repository = &database.repository;
        seed_groups(repository).await;
        let ada = account("ada", &["admin"]);
        let grace = account("grace", &["admin"]);
        repository.create_user(&ada).await.unwrap();
        repository.create_user(&grace).await.unwrap();
        let (mut other, other_pid) = hold_administrators_lock(&database.pool).await;
        let demotion = tokio::spawn({
            let repository = repository.clone();
            let user = User {
                groups: vec!["member".to_string()],
                ..ada.clone()
            };
            async move { repository.update_user(&user.summary()).await }
        });
        database.wait_until_blocked_by(other_pid).await;
        sqlx::query("DELETE FROM user_groups WHERE user_id = $1 AND group_name = 'admin'")
            .bind(grace.id.as_uuid())
            .execute(&mut *other)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO user_groups (user_id, group_name) VALUES ($1, 'member') \
             ON CONFLICT DO NOTHING",
        )
        .bind(grace.id.as_uuid())
        .execute(&mut *other)
        .await
        .unwrap();
        other.commit().await.unwrap();
        assert!(matches!(
            demotion.await.unwrap(),
            Err(RepositoryError::LastAdministrator)
        ));
        assert_eq!(
            username_and_groups(repository, ada.id).await.1,
            vec!["admin".to_string()]
        );
        repository.update_user(&grace.summary()).await.unwrap();
        let (mut other, other_pid) = hold_administrators_lock(&database.pool).await;
        let deletion = tokio::spawn({
            let repository = repository.clone();
            async move { repository.soft_delete_user(ada.id, grace.id).await }
        });
        database.wait_until_blocked_by(other_pid).await;
        sqlx::query("UPDATE users SET deleted_at = now(), deleted_by = $2 WHERE id = $1")
            .bind(grace.id.as_uuid())
            .bind(ada.id.as_uuid())
            .execute(&mut *other)
            .await
            .unwrap();
        other.commit().await.unwrap();
        assert!(matches!(
            deletion.await.unwrap(),
            Err(RepositoryError::LastAdministrator)
        ));
        assert!(repository.get_user_by_id(ada.id).await.unwrap().is_some());
        let (other, other_pid) = hold_administrators_lock(&database.pool).await;
        let seeding = tokio::spawn({
            let repository = repository.clone();
            async move { repository.ensure_group("admin").await }
        });
        database.wait_until_blocked_by(other_pid).await;
        other.rollback().await.unwrap();
        seeding.await.unwrap().unwrap();
    })
    .await;
}
#[tokio::test]
async fn identities_link_one_live_account_each_and_profiles_round_trip() {
    with_database(|database| async move {
        let repository = &database.repository;
        seed_groups(repository).await;
        let issuer = "https://id.example.com";
        let ada = member("ada").with_profile(UserProfile {
            first_name: Some("Ada".to_string()),
            last_name: Some("Lovelace".to_string()),
            avatar_url: Some("https://id.example.com/ada.png".to_string()),
        });
        repository
            .create_user_with_identity(&ada, &[], issuer, "ada-1")
            .await
            .unwrap();
        let found = repository
            .get_user_by_identity(issuer, "ada-1")
            .await
            .unwrap()
            .expect("the linked account");
        assert_eq!(found.id, ada.id);
        assert_eq!(found.profile, ada.profile);
        let listed = repository.list_users().await.unwrap();
        assert_eq!(listed[0].profile.first_name.as_deref(), Some("Ada"));
        let bob = member("bob");
        repository.create_user(&bob).await.unwrap();
        assert!(matches!(
            repository.link_identity(bob.id, issuer, "ada-1").await,
            Err(RepositoryError::IdentityTaken)
        ));
        repository
            .link_identity(bob.id, issuer, "bob-1")
            .await
            .unwrap();
        assert!(matches!(
            repository.link_identity(bob.id, issuer, "bob-2").await,
            Err(RepositoryError::IdentityTaken)
        ));
        repository
            .link_identity(bob.id, "https://other.example.com", "bob")
            .await
            .unwrap();
        repository
            .set_user_profile(ada.id, &UserProfile::default())
            .await
            .unwrap();
        let cleared = repository.get_user_by_id(ada.id).await.unwrap().unwrap();
        assert_eq!(cleared.profile, UserProfile::default());
        assert_eq!(cleared.username, "ada");
        assert!(repository.soft_delete_user(ada.id, bob.id).await.unwrap());
        assert!(
            repository
                .get_user_by_identity(issuer, "ada-1")
                .await
                .unwrap()
                .is_none()
        );
        let again = member("ada");
        repository
            .create_user_with_identity(&again, &[], issuer, "ada-1")
            .await
            .unwrap();
        assert_eq!(
            repository
                .get_user_by_identity(issuer, "ada-1")
                .await
                .unwrap()
                .unwrap()
                .id,
            again.id
        );
        assert!(matches!(
            repository
                .create_user_with_identity(&member("bob"), &[], issuer, "someone")
                .await,
            Err(RepositoryError::UsernameTaken)
        ));
        assert!(
            repository
                .get_user_by_identity(issuer, "someone")
                .await
                .unwrap()
                .is_none()
        );
    })
    .await;
}
async fn group_workspace_relation(pool: &PgPool, group: &str) -> Option<String> {
    sqlx::query_scalar(
        "SELECT relation FROM access_relations \
         WHERE subject_id = 'group:' || $1 AND object_type = 'system' AND object_id = 'workspace'",
    )
    .bind(group)
    .fetch_optional(pool)
    .await
    .unwrap()
}
#[tokio::test]
async fn groups_and_multi_group_memberships_round_trip_and_enforce_in_use_deletion() {
    with_database(|database| async move {
        let repository = &database.repository;
        seed_groups(repository).await;
        assert_eq!(
            group_workspace_relation(&database.pool, "admin")
                .await
                .as_deref(),
            Some("admin")
        );
        assert_eq!(
            group_workspace_relation(&database.pool, "member").await,
            None
        );

        assert!(repository.create_group("engineering").await.unwrap());
        assert!(!repository.create_group("engineering").await.unwrap());
        assert_eq!(
            group_workspace_relation(&database.pool, "engineering").await,
            None
        );
        assert!(
            repository
                .list_groups()
                .await
                .unwrap()
                .iter()
                .any(|group| group.name == "engineering" && !group.builtin)
        );

        let ada = account("ada", &["member", "engineering"]);
        let bob = account("bob", &["admin"]);
        repository.create_user(&ada).await.unwrap();
        repository.create_user(&bob).await.unwrap();
        assert_eq!(
            username_and_groups(repository, ada.id).await.1,
            vec!["engineering".to_string(), "member".to_string()]
        );
        assert_eq!(
            repository.delete_group("engineering").await.unwrap(),
            GroupDeletion::InUse
        );
        repository
            .update_user(
                &User {
                    groups: vec!["member".to_string()],
                    ..ada.clone()
                }
                .summary(),
            )
            .await
            .unwrap();
        let invitation = InvitationId::new();
        repository
            .create_invitation(
                invitation,
                "code-hash",
                &["member".to_string(), "engineering".to_string()],
                None,
                false,
                bob.id,
                Utc::now() + chrono::Duration::days(1),
            )
            .await
            .unwrap();
        assert_eq!(
            repository.delete_group("engineering").await.unwrap(),
            GroupDeletion::InUse
        );
        assert!(repository.revoke_invitation(invitation).await.unwrap());
        let gone = account("gone", &["engineering"]);
        repository.create_user(&gone).await.unwrap();
        assert!(repository.soft_delete_user(gone.id, bob.id).await.unwrap());
        let sole_invite = InvitationId::new();
        repository
            .create_invitation(
                sole_invite,
                "sole-code-hash",
                &["engineering".to_string()],
                None,
                false,
                bob.id,
                Utc::now() + chrono::Duration::days(1),
            )
            .await
            .unwrap();
        assert!(repository.revoke_invitation(sole_invite).await.unwrap());
        repository
            .set_relation(
                &SubjectId::group("engineering"),
                "folder",
                "0190a000-0000-7000-8000-000000000001",
                "viewer",
            )
            .await
            .unwrap();
        assert_eq!(
            repository.delete_group("engineering").await.unwrap(),
            GroupDeletion::Deleted
        );
        assert_eq!(
            group_workspace_relation(&database.pool, "engineering").await,
            None
        );
        assert!(
            repository
                .list_subject_relations(&SubjectId::group("engineering"))
                .await
                .unwrap()
                .is_empty()
        );
        let groups_of_gone: Vec<String> = sqlx::query_scalar(
            "SELECT group_name FROM user_groups WHERE user_id = $1 ORDER BY group_name",
        )
        .bind(gone.id.as_uuid())
        .fetch_all(&database.pool)
        .await
        .unwrap();
        assert_eq!(groups_of_gone, vec!["member".to_string()]);
        let invited_groups: Vec<String> = sqlx::query_scalar(
            "SELECT group_name FROM invitation_groups WHERE invitation_id = $1 ORDER BY group_name",
        )
        .bind(sole_invite.as_uuid())
        .fetch_all(&database.pool)
        .await
        .unwrap();
        assert_eq!(invited_groups, vec!["member".to_string()]);
        assert_eq!(
            repository.delete_group("engineering").await.unwrap(),
            GroupDeletion::NotFound
        );
    })
    .await;
}
#[tokio::test]
async fn oidc_multi_group_sync_round_trips_in_canonical_ascii_order() {
    with_database(|database| async move {
        let repository = &database.repository;
        seed_groups(repository).await;
        for group in ["engineering", "eng_lead", "eng-ops"] {
            assert!(repository.create_group(group).await.unwrap());
        }
        let issuer = "https://id.example.com";
        let ada = account("ada", &["engineering", "eng_lead", "eng-ops"]);
        repository
            .create_user_with_identity(&ada, &[], issuer, "ada-1")
            .await
            .unwrap();
        repository
            .create_session("ada-session", ada.id, &ada.password_hash)
            .await
            .unwrap();

        let expected = vec![
            "eng-ops".to_string(),
            "eng_lead".to_string(),
            "engineering".to_string(),
        ];
        assert_eq!(
            repository
                .get_user_by_identity(issuer, "ada-1")
                .await
                .unwrap()
                .unwrap()
                .groups,
            expected
        );
        assert_eq!(
            repository
                .get_session_user("ada-session")
                .await
                .unwrap()
                .unwrap()
                .groups,
            expected
        );
        assert_eq!(repository.list_users().await.unwrap()[0].groups, expected);
        let group_names: Vec<String> = repository
            .list_groups()
            .await
            .unwrap()
            .into_iter()
            .map(|group| group.name)
            .collect();
        assert_eq!(
            group_names,
            vec![
                "admin".to_string(),
                "member".to_string(),
                "eng-ops".to_string(),
                "eng_lead".to_string(),
                "engineering".to_string(),
            ]
        );
        let mut promoted = ada.summary();
        promoted.groups = vec!["admin".to_string(), "eng-ops".to_string()];
        repository.update_user(&promoted).await.unwrap();
        assert_eq!(
            repository
                .get_user_by_identity(issuer, "ada-1")
                .await
                .unwrap()
                .unwrap()
                .groups,
            vec!["admin".to_string(), "eng-ops".to_string()]
        );
        let mut demoted = promoted.clone();
        demoted.groups = vec!["eng-ops".to_string()];
        assert!(matches!(
            repository.update_user(&demoted).await,
            Err(RepositoryError::LastAdministrator)
        ));
    })
    .await;
}
#[tokio::test]
async fn postgres_access_relations_support_none_and_inheritance_breaks() {
    with_database(|database| async move {
        let repository = &database.repository;
        seed_groups(repository).await;
        let user = account("pat", &["member"]);
        repository.create_user(&user).await.unwrap();
        let doc_a = planrs::ports::repository::DocumentId::new();
        let doc_b = planrs::ports::repository::DocumentId::new();
        let root_folder = "0190a000-0000-7000-8000-000000000001";
        let folder_a = "0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000099";
        let folder_b = "0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-00000000009a";
        assert!(
            repository
                .set_non_owner_relation(&SubjectId::user(user.id), "folder", root_folder, "viewer")
                .await
                .unwrap()
        );
        assert!(
            repository
                .set_non_owner_relation(
                    &SubjectId::user(user.id),
                    "document",
                    &doc_a.to_string(),
                    "none"
                )
                .await
                .unwrap()
        );
        assert!(
            repository
                .set_non_owner_relation(
                    &SubjectId::inherit(),
                    "document",
                    &doc_a.to_string(),
                    "none"
                )
                .await
                .unwrap()
        );
        assert!(
            repository
                .set_non_owner_relation(&SubjectId::inherit(), "folder", folder_a, "none")
                .await
                .unwrap()
        );
        let members = repository
            .list_workspace_member_ids(root_folder)
            .await
            .unwrap();
        assert!(members.contains(&user.id));

        let breaks = repository
            .list_inheritance_breaks(
                &[doc_a, doc_b],
                &[folder_a.to_string(), folder_b.to_string()],
            )
            .await
            .unwrap();
        assert_eq!(breaks.len(), 2);
        assert!(breaks.iter().any(|row| {
            row.subject_id == SubjectId::inherit()
                && row.object_type == "document"
                && row.object_id.as_str() == doc_a.to_string()
                && row.relation == "none"
        }));
        assert!(breaks.iter().any(|row| {
            row.subject_id == SubjectId::inherit()
                && row.object_type == "folder"
                && row.object_id.as_str() == folder_a
                && row.relation == "none"
        }));

        let folder_breaks = repository.list_folder_inheritance_breaks().await.unwrap();
        assert_eq!(folder_breaks.len(), 1);
        assert_eq!(folder_breaks[0].object_id.as_str(), folder_a);
    })
    .await;
}

#[tokio::test]
async fn directory_cache_invalidates_across_instances_and_batches_user_lookups() {
    with_database(|database| async move {
        let primary = &database.repository;
        let peer = database.restarted().await;
        seed_groups(primary).await;
        let alice = account("alice", &["admin"]);
        let bob = account("bob", &["member"]);
        primary.create_user(&alice).await.unwrap();
        primary.create_user(&bob).await.unwrap();

        let _ = primary.list_users().await.unwrap();
        let _ = peer.list_users().await.unwrap();
        let _ = peer.list_groups().await.unwrap();

        let batch = peer
            .get_user_summaries_by_ids(&[alice.id, bob.id, UserId::new()])
            .await
            .unwrap();
        assert_eq!(batch.len(), 2);
        assert_eq!(batch[&alice.id].username, "alice");
        assert_eq!(batch[&bob.id].username, "bob");

        primary
            .set_user_profile(
                alice.id,
                &UserProfile {
                    first_name: Some("Alice".to_string()),
                    last_name: Some("Lovelace".to_string()),
                    avatar_url: None,
                },
            )
            .await
            .unwrap();
        let local_after = primary
            .get_user_summaries_by_ids(&[alice.id])
            .await
            .unwrap();
        assert_eq!(
            local_after[&alice.id].profile.first_name.as_deref(),
            Some("Alice")
        );

        primary.ensure_group("platform").await.unwrap();
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let users = peer.list_users().await.unwrap();
            let groups = peer.list_groups().await.unwrap();
            let alice_updated = users
                .iter()
                .find(|u| u.id == alice.id)
                .and_then(|u| u.profile.first_name.as_deref())
                == Some("Alice");
            let has_platform = groups.iter().any(|g| g.name == "platform");
            if alice_updated && has_platform {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "peer directory cache did not invalidate via LISTEN directory_changed"
            );
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    })
    .await;
}

#[tokio::test]
async fn oidc_group_sync_preserves_manual_groups_and_skips_redundant_writes() {
    with_database(|database| async move {
        let repository = &database.repository;
        seed_groups(repository).await;
        for group in ["design", "engineering", "finance", "ops"] {
            assert!(repository.create_group(group).await.unwrap());
        }
        let issuer = "https://id.example.com";
        let ada = account("ada", &["design", "engineering", "member"]);
        repository
            .create_user_with_identity(
                &ada,
                &["design".to_string(), "engineering".to_string()],
                issuer,
                "ada-1",
            )
            .await
            .unwrap();
        assert_eq!(
            repository.list_manual_user_groups(ada.id).await.unwrap(),
            vec!["member".to_string()]
        );

        let mut with_manual = ada.summary();
        with_manual.groups = vec![
            "admin".to_string(),
            "design".to_string(),
            "engineering".to_string(),
            "finance".to_string(),
            "member".to_string(),
        ];
        repository.update_user(&with_manual).await.unwrap();
        assert_eq!(
            repository.list_manual_user_groups(ada.id).await.unwrap(),
            vec![
                "admin".to_string(),
                "finance".to_string(),
                "member".to_string(),
            ]
        );

        let gen_before_noop = repository.permission_generation().await.unwrap();
        let noop = repository
            .sync_oidc_groups(
                ada.id,
                &["design".to_string(), "engineering".to_string()],
                None,
            )
            .await
            .unwrap()
            .unwrap();
        assert!(!noop.changed);
        assert_eq!(
            noop.groups,
            vec!["admin", "design", "engineering", "finance", "member"]
        );
        assert_eq!(
            repository.permission_generation().await.unwrap(),
            gen_before_noop,
            "unchanged OIDC group sync must not fire user_groups write triggers"
        );

        let synced = repository
            .sync_oidc_groups(ada.id, &["engineering".to_string(), "ops".to_string()], None)
            .await
            .unwrap()
            .unwrap();
        assert!(synced.changed);
        assert_eq!(
            synced.groups,
            vec!["admin", "engineering", "finance", "member", "ops"]
        );
        assert_eq!(
            repository.list_manual_user_groups(ada.id).await.unwrap(),
            vec![
                "admin".to_string(),
                "finance".to_string(),
                "member".to_string(),
            ]
        );

        let cleared = repository
            .sync_oidc_groups(ada.id, &[], None)
            .await
            .unwrap()
            .unwrap();
        assert!(cleared.changed);
        assert_eq!(cleared.groups, vec!["admin", "finance", "member"]);

        let rows: Vec<(String, String)> = sqlx::query_as(
            "SELECT group_name, source FROM user_groups WHERE user_id = $1 ORDER BY group_name COLLATE \"C\" ASC",
        )
        .bind(ada.id.as_uuid())
        .fetch_all(&database.pool)
        .await
        .unwrap();
        assert_eq!(
            rows,
            vec![
                ("admin".to_string(), "manual".to_string()),
                ("finance".to_string(), "manual".to_string()),
                ("member".to_string(), "manual".to_string()),
            ]
        );

        let overlap = repository
            .sync_oidc_groups(ada.id, &["finance".to_string(), "ops".to_string()], None)
            .await
            .unwrap()
            .unwrap();
        assert!(overlap.changed);
        assert_eq!(overlap.groups, vec!["admin", "finance", "member", "ops"]);
        let after_drop = repository
            .sync_oidc_groups(ada.id, &[], None)
            .await
            .unwrap()
            .unwrap();
        assert!(after_drop.changed);
        assert_eq!(after_drop.groups, vec!["admin", "finance", "member"]);
    })
    .await;
}
