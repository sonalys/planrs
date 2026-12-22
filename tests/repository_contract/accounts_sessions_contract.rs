use chrono::Duration;
use planrs_api::{DocumentGroupBy, DocumentSortBy, SortDirection, ViewMode};

use super::{
    ContractBackend, admin, member,
    planrs::ports::repository::{
        DocumentId, GroupDeletion, InvitationId, RepositoryError, UserFavoriteRecord, UserProfile,
        UserViewPreferenceRecord,
    },
};

pub(crate) async fn onboarding_groups_and_users_contract(backend: &dyn ContractBackend) {
    let users = backend.users();
    let onboarding = backend.onboarding();
    users.ensure_group("admin").await.unwrap();
    users.ensure_group("member").await.unwrap();

    assert!(!onboarding.is_onboarding_complete().await.unwrap());
    let first_admin = admin("onboard_root");
    assert!(onboarding.create_initial_admin(&first_admin).await.unwrap());
    assert!(onboarding.is_onboarding_complete().await.unwrap());

    let second_admin = admin("onboard_second");
    assert!(
        !onboarding
            .create_initial_admin(&second_admin)
            .await
            .unwrap()
    );
    assert!(
        users
            .get_user_by_username("onboard_second")
            .await
            .unwrap()
            .is_none()
    );

    let mut demote_sole = first_admin.summary();
    demote_sole.groups = vec!["member".to_string()];
    assert!(matches!(
        users.update_user(&demote_sole).await,
        Err(RepositoryError::LastAdministrator)
    ));
    assert!(matches!(
        users.soft_delete_user(first_admin.id, first_admin.id).await,
        Err(RepositoryError::LastAdministrator)
    ));

    assert!(users.create_group("design").await.unwrap());
    assert!(!users.create_group("design").await.unwrap());
    assert_eq!(
        users.delete_group("missing").await.unwrap(),
        GroupDeletion::NotFound
    );

    let designer = member("designer").with_groups(["design", "member"]);
    users.create_user(&designer).await.unwrap();
    assert_eq!(
        users.delete_group("design").await.unwrap(),
        GroupDeletion::InUse
    );

    let mut without_design = designer.summary();
    without_design.groups = vec!["member".to_string()];
    users.update_user(&without_design).await.unwrap();
    assert_eq!(
        users.delete_group("design").await.unwrap(),
        GroupDeletion::Deleted
    );

    let uploaded_key = "a".repeat(64);
    let uploaded_avatar = UserProfile {
        first_name: Some("Ada".to_string()),
        last_name: Some("Lovelace".to_string()),
        avatar_url: Some(format!("/api/avatars/{uploaded_key}.png")),
    };
    users
        .set_user_profile(designer.id, &uploaded_avatar)
        .await
        .unwrap();
    let keys = users.avatar_blob_keys().await.unwrap();
    assert_eq!(keys.len(), 1);
    assert!(keys.iter().any(|key| key.as_str() == uploaded_key));

    let profile = UserProfile {
        first_name: Some("Ada".to_string()),
        last_name: Some("Lovelace".to_string()),
        avatar_url: Some("https://example.test/ada.png".to_string()),
    };
    users.set_user_profile(designer.id, &profile).await.unwrap();
    assert!(users.avatar_blob_keys().await.unwrap().is_empty());
    let reloaded = users
        .get_user_by_id(designer.id)
        .await
        .unwrap()
        .expect("designer exists");
    assert_eq!(reloaded.profile, profile);
    assert!(!reloaded.oidc_managed);

    users
        .link_identity(designer.id, "https://idp.example", "sub-123")
        .await
        .unwrap();
    let by_identity = users
        .get_user_by_identity("https://idp.example", "sub-123")
        .await
        .unwrap()
        .expect("identity resolves");
    assert_eq!(by_identity.id, designer.id);
    assert!(by_identity.oidc_managed);

    let oidc_user = member("oidc_member");
    users
        .create_user_with_identity(&oidc_user, &[], "https://idp.example", "sub-456")
        .await
        .unwrap();
    let resolved_oidc = users
        .get_user_by_identity("https://idp.example", "sub-456")
        .await
        .unwrap()
        .expect("created identity resolves");
    assert_eq!(resolved_oidc.id, oidc_user.id);
    assert!(resolved_oidc.oidc_managed);

    assert!(users.create_group("engineering").await.unwrap());
    assert!(users.create_group("finance").await.unwrap());
    assert!(users.create_group("ops").await.unwrap());
    let synced_user = member("oidc_synced").with_groups(["engineering", "member"]);
    users
        .create_user_with_identity(
            &synced_user,
            &["engineering".to_string()],
            "https://idp.example",
            "sub-789",
        )
        .await
        .unwrap();
    assert_eq!(
        users.list_manual_user_groups(synced_user.id).await.unwrap(),
        vec!["member".to_string()]
    );
    let mut with_finance = synced_user.summary();
    with_finance.groups = vec![
        "engineering".to_string(),
        "finance".to_string(),
        "member".to_string(),
    ];
    users.update_user(&with_finance).await.unwrap();
    assert_eq!(
        users.list_manual_user_groups(synced_user.id).await.unwrap(),
        vec!["finance".to_string(), "member".to_string()]
    );
    let synced = users
        .sync_oidc_groups(synced_user.id, &["ops".to_string()], None)
        .await
        .unwrap()
        .expect("synced user exists");
    assert!(synced.changed);
    assert_eq!(synced.groups, vec!["finance", "member", "ops"]);
    let noop = users
        .sync_oidc_groups(synced_user.id, &["ops".to_string()], None)
        .await
        .unwrap()
        .expect("synced user exists");
    assert!(!noop.changed);
    assert_eq!(noop.groups, vec!["finance", "member", "ops"]);
    let emptied = users
        .sync_oidc_groups(synced_user.id, &[], None)
        .await
        .unwrap()
        .expect("synced user exists");
    assert!(emptied.changed);
    assert_eq!(emptied.groups, vec!["finance", "member"]);
    assert!(
        users
            .soft_delete_user(synced_user.id, first_admin.id)
            .await
            .unwrap()
    );

    assert!(
        users
            .soft_delete_user(oidc_user.id, first_admin.id)
            .await
            .unwrap()
    );
    assert!(
        users
            .list_users()
            .await
            .unwrap()
            .iter()
            .all(|user| user.id != oidc_user.id)
    );
    let active_by_ids = users
        .get_user_summaries_by_ids(&[oidc_user.id, designer.id])
        .await
        .unwrap();
    assert!(!active_by_ids.contains_key(&oidc_user.id));
    assert_eq!(
        active_by_ids.get(&designer.id).map(|u| u.username.as_str()),
        Some("designer")
    );
    let all_by_ids = users
        .get_user_summaries_by_ids_including_deleted(&[oidc_user.id, designer.id])
        .await
        .unwrap();
    assert_eq!(
        all_by_ids.get(&oidc_user.id).map(|u| u.username.as_str()),
        Some("oidc_member")
    );
    assert_eq!(
        all_by_ids.get(&designer.id).map(|u| u.username.as_str()),
        Some("designer")
    );
    let all_records = users.list_users_including_deleted().await.unwrap();
    let deleted_record = all_records
        .iter()
        .find(|record| record.summary.id == oidc_user.id)
        .expect("soft-deleted user listed when including deleted");
    assert_eq!(deleted_record.summary.username, "oidc_member");
    assert!(deleted_record.deleted_at.is_some());
}

pub(crate) async fn invitations_sessions_and_preferences_contract(backend: &dyn ContractBackend) {
    let users = backend.users();
    let invitations = backend.invitations();
    let sessions = backend.sessions();
    users.ensure_group("admin").await.unwrap();
    users.ensure_group("member").await.unwrap();

    let creator = admin("inv_admin");
    let invitee = member("inv_member");
    users.create_user(&creator).await.unwrap();
    users.create_user(&invitee).await.unwrap();

    let future = chrono::Utc::now() + Duration::hours(2);
    let active_id = InvitationId::new();
    let created = invitations
        .create_invitation(
            active_id,
            "code-hash-1",
            &["member".to_string()],
            Some("inv_member"),
            true,
            creator.id,
            future,
        )
        .await
        .unwrap();
    assert_eq!(created.id, active_id);
    assert!(
        invitations
            .find_invitation_by_code("code-hash-1")
            .await
            .unwrap()
            .is_some()
    );

    let consumed = invitations
        .consume_invitation("code-hash-1", invitee.id)
        .await
        .unwrap()
        .expect("active invitation consumed");
    assert_eq!(consumed.used_by, Some(invitee.id));
    assert!(
        invitations
            .consume_invitation("code-hash-1", invitee.id)
            .await
            .unwrap()
            .is_none()
    );
    assert!(!invitations.revoke_invitation(active_id).await.unwrap());

    let revocable_id = InvitationId::new();
    invitations
        .create_invitation(
            revocable_id,
            "code-hash-2",
            &["member".to_string()],
            None,
            false,
            creator.id,
            future,
        )
        .await
        .unwrap();
    assert!(invitations.revoke_invitation(revocable_id).await.unwrap());
    assert!(!invitations.revoke_invitation(revocable_id).await.unwrap());
    assert!(
        invitations
            .consume_invitation("code-hash-2", invitee.id)
            .await
            .unwrap()
            .is_none()
    );

    assert!(invitations.archive_invitation(revocable_id).await.unwrap());
    assert!(!invitations.archive_invitation(revocable_id).await.unwrap());
    let listed = invitations.list_invitations().await.unwrap();
    assert!(listed.iter().any(|inv| inv.id == active_id));
    assert!(!listed.iter().any(|inv| inv.id == revocable_id));

    sessions
        .create_session("tok-keep", invitee.id, &invitee.password_hash)
        .await
        .unwrap();
    sessions
        .create_session("tok-drop", invitee.id, &invitee.password_hash)
        .await
        .unwrap();
    assert!(
        sessions
            .create_session("tok-keep", invitee.id, &invitee.password_hash)
            .await
            .is_err()
    );
    assert_eq!(
        sessions
            .get_session_user("tok-keep")
            .await
            .unwrap()
            .map(|u| u.id),
        Some(invitee.id)
    );

    assert!(
        sessions
            .change_password(invitee.id, "hash:new-pw", Some("tok-keep"))
            .await
            .unwrap()
    );
    assert!(
        sessions
            .get_session_user("tok-drop")
            .await
            .unwrap()
            .is_none()
    );
    let kept = sessions
        .get_session_user("tok-keep")
        .await
        .unwrap()
        .expect("kept session stays valid");
    assert_eq!(kept.password_hash, "hash:new-pw");

    assert!(sessions.delete_session("tok-keep").await.unwrap());
    assert!(!sessions.delete_session("tok-keep").await.unwrap());

    sessions
        .create_session("tok-a", invitee.id, "hash:new-pw")
        .await
        .unwrap();
    sessions
        .create_session("tok-b", invitee.id, "hash:new-pw")
        .await
        .unwrap();
    assert_eq!(sessions.delete_user_sessions(invitee.id).await.unwrap(), 2);

    let fav_doc = DocumentId::new().to_string();
    let initial_favs = vec![
        UserFavoriteRecord {
            target_type: "document".to_string(),
            target_id: fav_doc.clone(),
            position: 0,
        },
        UserFavoriteRecord {
            target_type: "folder".to_string(),
            target_id: "work".to_string(),
            position: 1,
        },
    ];
    let saved = users
        .replace_user_favorites(invitee.id, &initial_favs)
        .await
        .unwrap();
    assert_eq!(saved, initial_favs);
    assert_eq!(
        users.list_user_favorites(invitee.id).await.unwrap(),
        initial_favs
    );
    assert!(
        users
            .list_user_favorites(creator.id)
            .await
            .unwrap()
            .is_empty()
    );

    let pref_v1 = UserViewPreferenceRecord {
        scope_key: "folder:work".to_string(),
        view_mode: ViewMode::Table,
        sort_by: DocumentSortBy::Name,
        sort_dir: SortDirection::Asc,
        group_by: DocumentGroupBy::None,
    };
    let pref_v2 = UserViewPreferenceRecord {
        scope_key: "folder:work".to_string(),
        view_mode: ViewMode::Grid,
        sort_by: DocumentSortBy::UpdatedAt,
        sort_dir: SortDirection::Desc,
        group_by: DocumentGroupBy::Name,
    };
    assert_eq!(
        users
            .set_user_view_preference(invitee.id, &pref_v1)
            .await
            .unwrap(),
        pref_v1
    );
    assert_eq!(
        users
            .set_user_view_preference(invitee.id, &pref_v2)
            .await
            .unwrap(),
        pref_v2
    );
    assert_eq!(
        users.list_user_view_preferences(invitee.id).await.unwrap(),
        vec![pref_v2]
    );
}
