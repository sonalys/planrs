use super::{
    ContractBackend, admin, member,
    planrs::{
        auth::PUBLIC_SUBJECT,
        ports::repository::{DeleteRelationOutcome, DocumentId, GroupDeletion, SubjectId},
    },
};

pub(crate) async fn generation_bumps_and_owner_protection_contract(backend: &dyn ContractBackend) {
    let users = backend.users();
    let access = backend.access();
    users.ensure_group("admin").await.unwrap();
    users.ensure_group("member").await.unwrap();
    assert!(users.create_group("design").await.unwrap());
    assert!(users.create_group("temp").await.unwrap());

    let root_admin = admin("access_admin");
    let alice = member("access_alice");
    let bob = member("access_bob");
    users.create_user(&root_admin).await.unwrap();
    users.create_user(&alice).await.unwrap();
    users.create_user(&bob).await.unwrap();

    let alice_sub = SubjectId::user(alice.id);
    let bob_sub = SubjectId::user(bob.id);
    let doc_id = DocumentId::new().to_string();

    let mut generation = access.permission_generation().await.unwrap();

    access
        .set_relation(&alice_sub, "document", &doc_id, "owner")
        .await
        .unwrap();
    let next = access.permission_generation().await.unwrap();
    assert!(next > generation);
    generation = next;

    assert!(
        !access
            .set_non_owner_relation(&alice_sub, "document", &doc_id, "viewer")
            .await
            .unwrap()
    );
    assert_eq!(
        access
            .get_relation(&alice_sub, "document", &doc_id)
            .await
            .unwrap()
            .as_deref(),
        Some("owner")
    );
    assert_eq!(
        access
            .delete_non_owner_relation(&alice_sub, "document", &doc_id)
            .await
            .unwrap(),
        DeleteRelationOutcome::ProtectedOwner
    );
    assert_eq!(
        access
            .delete_non_owner_relation(&bob_sub, "document", &doc_id)
            .await
            .unwrap(),
        DeleteRelationOutcome::NotFound
    );

    assert!(
        access
            .set_non_owner_relation(&bob_sub, "document", &doc_id, "editor")
            .await
            .unwrap()
    );
    let next = access.permission_generation().await.unwrap();
    assert!(next > generation);
    generation = next;
    assert!(
        access
            .has_relation(
                std::slice::from_ref(&bob_sub),
                "document",
                &doc_id,
                "editor"
            )
            .await
            .unwrap()
    );

    assert_eq!(
        access
            .delete_non_owner_relation(&bob_sub, "document", &doc_id)
            .await
            .unwrap(),
        DeleteRelationOutcome::Deleted
    );
    let next = access.permission_generation().await.unwrap();
    assert!(next > generation);
    generation = next;

    let previous_owners = access
        .transfer_owner("document", &doc_id, &bob_sub)
        .await
        .unwrap();
    assert_eq!(previous_owners, vec![alice_sub.clone()]);
    assert_eq!(
        access
            .get_relation(&bob_sub, "document", &doc_id)
            .await
            .unwrap()
            .as_deref(),
        Some("owner")
    );
    assert_eq!(
        access
            .get_relation(&alice_sub, "document", &doc_id)
            .await
            .unwrap(),
        None
    );
    let next = access.permission_generation().await.unwrap();
    assert!(next > generation);
    generation = next;

    assert!(
        access
            .delete_relation(&bob_sub, "document", &doc_id)
            .await
            .unwrap()
    );
    assert!(
        !access
            .delete_relation(&bob_sub, "document", &doc_id)
            .await
            .unwrap()
    );
    let next = access.permission_generation().await.unwrap();
    assert!(next > generation);
    generation = next;

    let mut updated_alice = alice.summary();
    updated_alice.groups = vec!["design".to_string(), "member".to_string()];
    users.update_user(&updated_alice).await.unwrap();
    let next = access.permission_generation().await.unwrap();
    assert!(next > generation);
    generation = next;

    assert_eq!(
        users.delete_group("temp").await.unwrap(),
        GroupDeletion::Deleted
    );
    let next = access.permission_generation().await.unwrap();
    assert!(next > generation);
    generation = next;

    assert!(users.soft_delete_user(bob.id, root_admin.id).await.unwrap());
    let next = access.permission_generation().await.unwrap();
    assert!(next > generation);
}

pub(crate) async fn inheritance_breaks_and_workspace_members_contract(
    backend: &dyn ContractBackend,
) {
    let users = backend.users();
    let access = backend.access();
    users.ensure_group("member").await.unwrap();
    let u1 = member("ws_u1");
    let u2 = member("ws_u2");
    let u3 = member("ws_u3");
    let u4 = member("ws_u4");
    for user in [&u1, &u2, &u3, &u4] {
        users.create_user(user).await.unwrap();
    }

    let doc_broken = DocumentId::new();
    let doc_normal = DocumentId::new();
    let inherit = SubjectId::inherit();
    let public_subject: SubjectId = PUBLIC_SUBJECT.parse().unwrap();

    access
        .set_relation(&inherit, "document", &doc_broken.to_string(), "none")
        .await
        .unwrap();
    access
        .set_relation(&inherit, "folder", "ws/private", "none")
        .await
        .unwrap();
    access
        .set_relation(&inherit, "folder", "other/locked", "none")
        .await
        .unwrap();

    assert!(
        access
            .list_inheritance_breaks(&[], &[])
            .await
            .unwrap()
            .is_empty()
    );

    let scoped = access
        .list_inheritance_breaks(
            &[doc_broken, doc_normal],
            &["ws/private".to_string(), "ws/open".to_string()],
        )
        .await
        .unwrap();
    let scoped_keys: Vec<(&str, &str)> = scoped
        .iter()
        .map(|rel| (rel.object_type.as_str(), rel.object_id.as_str()))
        .collect();
    assert_eq!(scoped_keys.len(), 2);
    assert!(scoped_keys.contains(&("document", doc_broken.to_string().as_str())));
    assert!(scoped_keys.contains(&("folder", "ws/private")));

    let all_folder_breaks = access.list_folder_inheritance_breaks().await.unwrap();
    let folder_ids: Vec<&str> = all_folder_breaks
        .iter()
        .map(|rel| rel.object_id.as_str())
        .collect();
    assert_eq!(folder_ids, vec!["other/locked", "ws/private"]);

    access
        .set_relation(&SubjectId::user(u1.id), "folder", "ws", "viewer")
        .await
        .unwrap();
    access
        .set_relation(&SubjectId::user(u1.id), "folder", "ws/sub", "editor")
        .await
        .unwrap();
    access
        .set_relation(&SubjectId::user(u2.id), "folder", "ws/deep/a", "editor")
        .await
        .unwrap();
    access
        .set_relation(&SubjectId::user(u3.id), "folder", "ws/owned", "owner")
        .await
        .unwrap();
    access
        .set_relation(&SubjectId::user(u4.id), "folder", "ws/sub", "none")
        .await
        .unwrap();
    access
        .set_relation(&SubjectId::user(u4.id), "folder", "ws-other", "viewer")
        .await
        .unwrap();
    access
        .set_relation(&public_subject, "folder", "ws", "viewer")
        .await
        .unwrap();

    let mut expected = vec![u1.id, u2.id, u3.id];
    expected.sort();
    let members = access.list_workspace_member_ids("ws").await.unwrap();
    assert_eq!(members, expected);
}
