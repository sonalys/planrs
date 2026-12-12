//! WebSocket read/write access checks, revocation, and live revalidation tests.

use planrs_api::{DeleteRelationInput, ObjectId, SetRelationInput, WorkspaceBackend};
use serde_json::json;

use super::*;
use crate::services::{
    documents::update_document_properties_service, workspace::ServerWorkspaceBackend,
};

#[tokio::test]
async fn websocket_requires_read_access_to_subscribe_and_write_access_to_mutate() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": PRIVATE_FOLDER,
            "title": "Private page"
        }))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;

    let mut socket = server.connect(&bob_token).await;
    let initial = consume_initial_access(&mut socket).await;
    assert_eq!(initial["relations"], json!([]));

    let denied = subscribe_outcome(&mut socket, page.id, json!({"kind": "stream"})).await;
    assert_eq!(denied["type"], json!("error"));
    // Unreadable documents must look missing, not forbidden.
    assert_eq!(denied["message"], json!("Document not found"));
    let denied = subscribe_outcome(
        &mut socket,
        page.id,
        json!({"kind": "sections", "sections": ["title"]}),
    )
    .await;
    assert_eq!(denied["message"], json!("Document not found"));

    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "viewer",
        )
        .await;
    let granted = next_text_of_type(&mut socket, "access_changed").await;
    assert_eq!(granted["relations"][0]["relation"], json!("viewer"));

    let _initial_update = subscribe_stream(&mut socket, page.id).await;

    // Reads over the subscription are allowed.
    send_json(
        &mut socket,
        json!({"type": "get_section", "document_id": page.id, "section": "title"}),
    )
    .await;
    let section = next_text_of_type(&mut socket, "section").await;
    assert_eq!(section["value"], json!("Original"));

    // Text and binary writes are rejected for a read-only grant.
    send_json(
        &mut socket,
        json!({
            "type": "define_shape",
            "document_id": page.id,
            "name": "page",
            "sections": { "title": "string" }
        }),
    )
    .await;
    assert_eq!(
        expect_error(&mut socket).await["message"],
        json!("Forbidden")
    );

    send_json(
        &mut socket,
        json!({
            "type": "set_section",
            "document_id": page.id,
            "operation": { "section": "title", "value": "Hacked" }
        }),
    )
    .await;
    assert_eq!(
        expect_error(&mut socket).await["message"],
        json!("Forbidden")
    );

    send_binary_frame(&mut socket, page.id, &[1, 2, 3]).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["message"], json!("Forbidden"));
    assert_eq!(rejected["retry"], json!(false));
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Original"))
    );

    // Upgrading the relation immediately unlocks writes on the same socket.
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await;
    let updated = next_text_of_type(&mut socket, "access_changed").await;
    assert_eq!(updated["relations"][0]["relation"], json!("editor"));

    send_json(
        &mut socket,
        json!({
            "type": "set_section",
            "document_id": page.id,
            "operation": { "section": "title", "value": "Edited" }
        }),
    )
    .await;
    let _update = receive_binary(&mut socket).await;
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Edited"))
    );
}

#[tokio::test]
async fn websocket_revokes_subscription_when_access_is_removed() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let (admin_id, _) = server.session("admin", "admin").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Shared page"
        }))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "viewer",
        )
        .await;

    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _initial_update = subscribe_stream(&mut socket, page.id).await;

    let admin = admin_principal(admin_id);
    ServerWorkspaceBackend {
        state: &server.state,
        principal: &admin,
    }
    .delete_relation(DeleteRelationInput {
        subject_id: SubjectId::user(bob_id),
        object_type: "document".to_string(),
        object_id: ObjectId::document(page.id),
    })
    .await
    .unwrap();

    let error = expect_error(&mut socket).await;
    assert_eq!(error["document_id"], json!(page.id));
    assert_eq!(error["message"], json!("Document not found"));

    let access_changed = next_text_of_type(&mut socket, "access_changed").await;
    assert_eq!(access_changed["relations"], json!([]));

    let denied = subscribe_outcome(&mut socket, page.id, json!({"kind": "stream"})).await;
    assert_eq!(denied["type"], json!("error"));

    send_binary_frame(&mut socket, page.id, &[4, 5, 6]).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["message"], json!("No writable subscription"));
    assert_eq!(rejected["retry"], json!(true));

    send_json(
        &mut socket,
        json!({
            "type": "set_section",
            "document_id": page.id,
            "operation": { "section": "title", "value": "Hacked" }
        }),
    )
    .await;
    assert_eq!(
        expect_error(&mut socket).await["message"],
        json!("Subscribe to the document before sending commands")
    );
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Original"))
    );
}

#[tokio::test]
async fn websocket_rejects_queued_offline_update_after_access_downgrade() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let (admin_id, _) = server.session("admin", "admin").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Shared page"
        }))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await;

    // Bob edits while authorized, but disconnects before the edit reaches
    // the server. The queued update below is exactly what the local-first
    // client would replay on reconnect.
    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _initial = subscribe_stream(&mut socket, page.id).await;
    let offline_update = queued_title_update(&server.state, page.id, "Offline edit").await;
    socket.close(None).await.unwrap();

    // The admin downgrades Bob while his socket is gone, so no
    // access_changed event can correct his stale local authorization.
    let admin = admin_principal(admin_id);
    ServerWorkspaceBackend {
        state: &server.state,
        principal: &admin,
    }
    .set_relation(SetRelationInput {
        subject_id: SubjectId::user(bob_id),
        object_type: "document".to_string(),
        object_id: ObjectId::document(page.id),
        relation: "viewer".to_string(),
    })
    .await
    .unwrap();

    // On reconnect the client still sends its queued write before applying
    // the fresh read-only snapshot. The server must validate against the
    // current relations and reject it.
    let mut socket = server.connect(&bob_token).await;
    let _initial = subscribe_stream(&mut socket, page.id).await;
    send_binary_frame(&mut socket, page.id, &offline_update).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["message"], json!("Forbidden"));
    assert_eq!(rejected["retry"], json!(false));
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Original")),
        "a stale offline write must not be persisted"
    );

    // The same socket still allows reads and reports the authoritative
    // value, so the client can roll its optimistic state back.
    send_json(
        &mut socket,
        json!({"type": "get_section", "document_id": page.id, "section": "title"}),
    )
    .await;
    let section = next_text_of_type(&mut socket, "section").await;
    assert_eq!(section["value"], json!("Original"));

    // Regranting editor lets a later reconnect apply the same pending
    // update; the rejection only reflects the authorization at write time.
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await;
    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _initial = subscribe_stream(&mut socket, page.id).await;
    send_binary_frame(&mut socket, page.id, &offline_update).await;
    let _update = receive_binary(&mut socket).await;
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Offline edit"))
    );
}

#[tokio::test]
async fn websocket_rejects_queued_offline_update_after_access_revocation() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let (admin_id, _) = server.session("admin", "admin").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Shared page"
        }))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await;

    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _initial = subscribe_stream(&mut socket, page.id).await;
    let offline_update = queued_title_update(&server.state, page.id, "Offline edit").await;
    socket.close(None).await.unwrap();

    let admin = admin_principal(admin_id);
    ServerWorkspaceBackend {
        state: &server.state,
        principal: &admin,
    }
    .delete_relation(DeleteRelationInput {
        subject_id: SubjectId::user(bob_id),
        object_type: "document".to_string(),
        object_id: ObjectId::document(page.id),
    })
    .await
    .unwrap();

    // Without read access the subscription itself is denied, so a queued
    // update is never applied: without a subscription it is refused before
    // the server looks at it.
    let mut socket = server.connect(&bob_token).await;
    let denied = subscribe_outcome(&mut socket, page.id, json!({"kind": "stream"})).await;
    assert_eq!(denied["type"], json!("error"));
    assert_eq!(denied["message"], json!("Document not found"));

    send_binary_frame(&mut socket, page.id, &offline_update).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["message"], json!("No writable subscription"));
    assert_eq!(rejected["retry"], json!(true));
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Original"))
    );
}

#[tokio::test]
async fn websocket_revalidates_writes_when_relations_change() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let (admin_id, _) = server.session("admin", "admin").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": WORKSPACE_FOLDER,
            "title": "Shared page"
        }))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await;

    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _initial_update = subscribe_stream(&mut socket, page.id).await;

    let admin = admin_principal(admin_id);
    let backend = || ServerWorkspaceBackend {
        state: &server.state,
        principal: &admin,
    };

    send_json(
        &mut socket,
        json!({
            "type": "set_section",
            "document_id": page.id,
            "operation": { "section": "title", "value": "One" }
        }),
    )
    .await;
    let _update = receive_binary(&mut socket).await;
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("One"))
    );

    // Downgrade to viewer: cached subscription state must follow.
    backend()
        .set_relation(SetRelationInput {
            subject_id: SubjectId::user(bob_id),
            object_type: "document".to_string(),
            object_id: ObjectId::document(page.id),
            relation: "viewer".to_string(),
        })
        .await
        .unwrap();
    let downgraded = next_text_of_type(&mut socket, "access_changed").await;
    assert_eq!(downgraded["relations"][0]["relation"], json!("viewer"));

    send_json(
        &mut socket,
        json!({
            "type": "set_section",
            "document_id": page.id,
            "operation": { "section": "title", "value": "Two" }
        }),
    )
    .await;
    assert_eq!(
        expect_error(&mut socket).await["message"],
        json!("Forbidden")
    );

    send_binary_frame(&mut socket, page.id, &[7, 8, 9]).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["message"], json!("Forbidden"));
    assert_eq!(rejected["retry"], json!(false));
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("One"))
    );

    // Re-granting editor restores write access without reconnecting.
    backend()
        .set_relation(SetRelationInput {
            subject_id: SubjectId::user(bob_id),
            object_type: "document".to_string(),
            object_id: ObjectId::document(page.id),
            relation: "editor".to_string(),
        })
        .await
        .unwrap();
    let upgraded = next_text_of_type(&mut socket, "access_changed").await;
    assert_eq!(upgraded["relations"][0]["relation"], json!("editor"));

    send_json(
        &mut socket,
        json!({
            "type": "set_section",
            "document_id": page.id,
            "operation": { "section": "title", "value": "Three" }
        }),
    )
    .await;
    let _update = receive_binary(&mut socket).await;
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Three"))
    );
}

#[tokio::test]
async fn websocket_revalidates_inherited_folder_access_when_relations_change() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let (admin_id, _) = server.session("admin", "admin").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": TEAM_FOLDER,
            "title": "Team page"
        }))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    server
        .grant(&SubjectId::user(bob_id), "folder", TEAM_FOLDER, "editor")
        .await;

    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _initial_update = subscribe_stream(&mut socket, page.id).await;

    let admin = admin_principal(admin_id);
    let backend = || ServerWorkspaceBackend {
        state: &server.state,
        principal: &admin,
    };

    // Downgrading the inherited folder grant keeps read access but
    // removes write access on the live subscription.
    backend()
        .set_relation(SetRelationInput {
            subject_id: SubjectId::user(bob_id),
            object_type: "folder".to_string(),
            object_id: ObjectId::folder(TEAM_FOLDER),
            relation: "viewer".to_string(),
        })
        .await
        .unwrap();
    let downgraded = next_text_of_type(&mut socket, "access_changed").await;
    assert_eq!(downgraded["relations"][0]["relation"], json!("viewer"));

    send_json(
        &mut socket,
        json!({
            "type": "set_section",
            "document_id": page.id,
            "operation": { "section": "title", "value": "Hacked" }
        }),
    )
    .await;
    assert_eq!(
        expect_error(&mut socket).await["message"],
        json!("Forbidden")
    );

    send_json(
        &mut socket,
        json!({"type": "get_section", "document_id": page.id, "section": "title"}),
    )
    .await;
    let section = next_text_of_type(&mut socket, "section").await;
    assert_eq!(section["value"], json!("Original"));

    // Removing the folder grant revokes the inherited subscription.
    backend()
        .delete_relation(DeleteRelationInput {
            subject_id: SubjectId::user(bob_id),
            object_type: "folder".to_string(),
            object_id: ObjectId::folder(TEAM_FOLDER),
        })
        .await
        .unwrap();
    let error = expect_error(&mut socket).await;
    assert_eq!(error["message"], json!("Document not found"));
    let _access_changed = next_text_of_type(&mut socket, "access_changed").await;

    let denied = subscribe_outcome(&mut socket, page.id, json!({"kind": "stream"})).await;
    assert_eq!(denied["message"], json!("Document not found"));
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Original"))
    );
}

#[tokio::test]
async fn websocket_access_follows_document_folder_changes() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let (admin_id, _) = server.session("admin", "admin").await;
    server
        .grant(&SubjectId::user(bob_id), "folder", PUBLIC_FOLDER, "editor")
        .await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": SECRET_FOLDER,
            "title": "Moving page"
        }))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;

    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let denied = subscribe_outcome(&mut socket, page.id, json!({"kind": "stream"})).await;
    assert_eq!(denied["message"], json!("Document not found"));

    let admin = admin_principal(admin_id);

    // Moving the page into a writable folder makes it subscribable.
    update_document_properties_service(
        &server.state,
        &admin,
        page.id,
        json!({ "folder": PUBLIC_FOLDER }),
    )
    .await
    .unwrap();
    let subscribed = subscribe_outcome(&mut socket, page.id, json!({"kind": "stream"})).await;
    assert_eq!(subscribed["type"], json!("subscribed"));
    let _initial_update = receive_binary(&mut socket).await;

    send_json(
        &mut socket,
        json!({
            "type": "set_section",
            "document_id": page.id,
            "operation": { "section": "title", "value": "Moved" }
        }),
    )
    .await;
    let _update = receive_binary(&mut socket).await;
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Moved"))
    );

    // Moving it back out of reach revokes the live subscription.
    update_document_properties_service(
        &server.state,
        &admin,
        page.id,
        json!({ "folder": SECRET_FOLDER }),
    )
    .await
    .unwrap();
    let error = expect_error(&mut socket).await;
    assert_eq!(error["message"], json!("Document not found"));

    send_binary_frame(&mut socket, page.id, &[1, 2]).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["message"], json!("No writable subscription"));
    assert_eq!(rejected["retry"], json!(true));
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Moved"))
    );
}

#[tokio::test]
async fn websocket_public_grants_never_allow_unauthenticated_writes() {
    let server = TestServer::start().await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": PUBLIC_FOLDER,
            "title": "Public page"
        }))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;
    server
        .grant(&SubjectId::public(), "folder", PUBLIC_FOLDER, "viewer")
        .await;

    let mut socket = server.connect_anonymous().await;
    let initial = consume_initial_access(&mut socket).await;
    assert_eq!(initial["relations"][0]["relation"], json!("viewer"));

    let _initial_update = subscribe_stream(&mut socket, page.id).await;
    send_json(
        &mut socket,
        json!({
            "type": "set_section",
            "document_id": page.id,
            "operation": { "section": "title", "value": "Hacked" }
        }),
    )
    .await;
    assert_eq!(
        expect_error(&mut socket).await["message"],
        json!("Forbidden")
    );

    // FR-AUTH-005: even an editor grant is capped at read for a public
    // principal. A binary update without a signed-in member is refused
    // before any grant is weighed, and may be sent again once a member
    // signs in (FR-COLLAB-018, FR-SESSION-011).
    server
        .grant(&SubjectId::public(), "folder", PUBLIC_FOLDER, "editor")
        .await;
    let upgraded = next_text_of_type(&mut socket, "access_changed").await;
    assert_eq!(upgraded["relations"][0]["relation"], json!("editor"));

    send_binary_frame(&mut socket, page.id, &[3, 4]).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["message"], json!("Authentication required"));
    assert_eq!(rejected["retry"], json!(true));
    assert_eq!(
        server.snapshot_section(page.id, "title").await,
        Some(json!("Original"))
    );
}

// FR-ACCESS-006: moving a parent document out of reach revokes live WebSocket
// subscriptions on its descendants and on blobs referencing those descendants.
#[tokio::test]
async fn websocket_moving_parent_revokes_descendant_and_blob_subscriptions() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let (admin_id, _) = server.session("admin", "admin").await;
    server
        .grant(&SubjectId::user(bob_id), "folder", PUBLIC_FOLDER, "editor")
        .await;

    let parent = server
        .document(json!({
            "content_type": "page",
            "folder": PUBLIC_FOLDER,
            "title": "Parent"
        }))
        .await;
    let child = server
        .document(json!({
            "content_type": "page",
            "parent": parent.id.to_string(),
            "title": "Child"
        }))
        .await;
    let grandchild = server
        .document(json!({
            "content_type": "page",
            "parent": child.id.to_string(),
            "title": "Grandchild"
        }))
        .await;
    let blob = server
        .document(json!({
            "content_type": "blob",
            "referrers": [grandchild.id.to_string()]
        }))
        .await;

    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _ = subscribe_stream(&mut socket, grandchild.id).await;
    let _ = subscribe_stream(&mut socket, blob.id).await;

    let admin = admin_principal(admin_id);
    update_document_properties_service(
        &server.state,
        &admin,
        parent.id,
        json!({ "folder": SECRET_FOLDER }),
    )
    .await
    .unwrap();

    let first = expect_error(&mut socket).await;
    let second = expect_error(&mut socket).await;
    let revoked_ids: std::collections::HashSet<String> = [first, second]
        .into_iter()
        .map(|error| {
            assert_eq!(error["message"], json!("Document not found"));
            error["document_id"].as_str().unwrap().to_string()
        })
        .collect();
    assert_eq!(
        revoked_ids,
        std::collections::HashSet::from([grandchild.id.to_string(), blob.id.to_string()])
    );

    let denied_grandchild =
        subscribe_outcome(&mut socket, grandchild.id, json!({"kind": "stream"})).await;
    assert_eq!(denied_grandchild["message"], json!("Document not found"));
    let denied_blob = subscribe_outcome(&mut socket, blob.id, json!({"kind": "stream"})).await;
    assert_eq!(denied_blob["message"], json!("Document not found"));
}

// FR-ACCESS-006: `get_section`, periodic write revalidation, and lagged
// `resync` all revalidate read access and evict revoked subscriptions even
// when a hub revocation event was not delivered.
#[tokio::test]
async fn websocket_get_section_write_revalidation_and_resync_evict_revoked_subscriptions() {
    let server = TestServer::start().await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let page = server
        .document(json!({
            "content_type": "page",
            "folder": PRIVATE_FOLDER,
            "title": "Secret"
        }))
        .await;
    seed_page_shape(&server.state, page.id, "Original").await;

    // 1. `get_section` revalidates read access and evicts when revoked.
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "viewer",
        )
        .await;
    let mut socket = server.connect(&bob_token).await;
    consume_initial_access(&mut socket).await;
    let _ = subscribe_stream(&mut socket, page.id).await;
    // Remove grant directly in storage without publishing to the hub.
    server
        .access
        .delete_relation(&SubjectId::user(bob_id), "document", &page.id.to_string())
        .await
        .unwrap();
    send_json(
        &mut socket,
        json!({"type": "get_section", "document_id": page.id, "section": "title"}),
    )
    .await;
    let error = expect_error(&mut socket).await;
    assert_eq!(error["document_id"], json!(page.id));
    assert_eq!(error["message"], json!("Document not found"));

    // 2. Lagged `resync` revalidates read access before sending document state.
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "viewer",
        )
        .await;
    let _ = next_text_of_type(&mut socket, "access_changed").await;
    let _ = subscribe_stream(&mut socket, page.id).await;
    server
        .access
        .delete_relation(&SubjectId::user(bob_id), "document", &page.id.to_string())
        .await
        .unwrap();
    // Overflow the 256-slot update broadcast channel to trigger `HubEvent::Resync`.
    let now = chrono::Utc::now();
    for id in 100..400_i64 {
        crate::controller::events::publish_update(
            &server.state,
            page.id,
            crate::ports::repository::DocumentUpdate {
                id,
                actor_id: UserId::new(),
                created_at: now,
                update: Vec::new(),
                section_changes: Vec::new(),
            },
        );
    }
    let error = expect_error(&mut socket).await;
    assert_eq!(error["document_id"], json!(page.id));
    assert_eq!(error["message"], json!("Document not found"));

    // 3. Write revalidation after the 2-second window evicts a revoked
    // subscription instead of leaving a dead read-only subscription alive.
    server
        .grant(
            &SubjectId::user(bob_id),
            "document",
            &page.id.to_string(),
            "editor",
        )
        .await;
    let _ = next_text_of_type(&mut socket, "access_changed").await;
    let _ = subscribe_stream(&mut socket, page.id).await;
    server
        .access
        .delete_relation(&SubjectId::user(bob_id), "document", &page.id.to_string())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(2_100)).await;
    let update = edit_update(&server.state, page.id, "title", json!("Stale")).await;
    send_binary_frame(&mut socket, page.id, &update).await;
    let error = expect_error(&mut socket).await;
    assert_eq!(error["document_id"], json!(page.id));
    assert_eq!(error["message"], json!("Document not found"));
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["message"], json!("Forbidden"));
    // A subsequent write sees the subscription was evicted.
    send_binary_frame(&mut socket, page.id, &update).await;
    let rejected = expect_update_rejected(&mut socket).await;
    assert_eq!(rejected["message"], json!("No writable subscription"));
}

// FR-ACCESS-006: `apply_access_relations` selects the freshest `DocumentMeta`
// per document deterministically and evaluates via `document_access_by_id` so a
// stale ancestor copy on another subscription never unions with a fresher move.
#[tokio::test]
async fn evaluate_access_relations_picks_freshest_meta_without_unioning_stale_snapshots() {
    use crate::{
        auth::{AccessRelation, DocumentMeta},
        controller::{
            ws_protocol::WsSubscriptionMode,
            ws_session::{Subscription, evaluate_access_relations},
        },
    };
    use std::{collections::HashMap, time::Instant};

    let principal = member_principal(UserId::new());
    let relations = vec![AccessRelation {
        subject_id: principal.subject_id.clone(),
        object_type: "folder".to_string(),
        object_id: ObjectId::folder(PUBLIC_FOLDER),
        relation: "editor".to_string(),
    }];
    let now = Instant::now();
    let older = now.checked_sub(Duration::from_secs(5)).unwrap_or(now);

    // Run multiple fresh UUID pairs so both HashMap bucket orders are exercised.
    for _ in 0..32 {
        let parent_id = DocumentId::new();
        let child_id = DocumentId::new();
        let stale_parent = DocumentMeta::from_properties(
            parent_id,
            &json!({ "content_type": "page", "folder": PUBLIC_FOLDER }),
        );
        let moved_parent = DocumentMeta::from_properties(
            parent_id,
            &json!({ "content_type": "page", "folder": SECRET_FOLDER }),
        );
        let child = DocumentMeta::from_properties(
            child_id,
            &json!({ "content_type": "checklist", "parent": parent_id.to_string() }),
        );

        let mut subscriptions = HashMap::new();
        subscriptions.insert(
            (parent_id, WsSubscriptionMode::Stream),
            Subscription::with_metas_for_test(
                parent_id,
                WsSubscriptionMode::Stream,
                true,
                now,
                vec![moved_parent],
            ),
        );
        subscriptions.insert(
            (child_id, WsSubscriptionMode::Stream),
            Subscription::with_metas_for_test(
                child_id,
                WsSubscriptionMode::Stream,
                true,
                older,
                vec![child, stale_parent],
            ),
        );

        let revoked = evaluate_access_relations(&principal, &mut subscriptions, &relations);
        let revoked_docs: std::collections::HashSet<DocumentId> =
            revoked.into_iter().map(|(id, _)| id).collect();
        assert_eq!(
            revoked_docs,
            std::collections::HashSet::from([parent_id, child_id]),
            "fresher moved parent must revoke both parent and child without unioning old folder"
        );
    }

    // Even when `child` refreshed later than `parent` and an intermediate
    // `evaluate_access_relations` ran while both were still readable, a second
    // evaluation must still preserve `child`'s newer metadata timestamp/revision.
    let parent_id = DocumentId::new();
    let child_id = DocumentId::new();
    let stale_parent = DocumentMeta::from_properties(
        parent_id,
        &json!({ "content_type": "page", "folder": PUBLIC_FOLDER }),
    );
    let moved_parent = DocumentMeta::from_properties(
        parent_id,
        &json!({ "content_type": "page", "folder": SECRET_FOLDER }),
    );
    let child = DocumentMeta::from_properties(
        child_id,
        &json!({ "content_type": "checklist", "parent": parent_id.to_string() }),
    );
    let mut subscriptions = HashMap::new();
    subscriptions.insert(
        (parent_id, WsSubscriptionMode::Stream),
        Subscription::with_metas_for_test(
            parent_id,
            WsSubscriptionMode::Stream,
            true,
            older,
            vec![stale_parent],
        ),
    );
    subscriptions.insert(
        (child_id, WsSubscriptionMode::Stream),
        Subscription::with_metas_for_test(
            child_id,
            WsSubscriptionMode::Stream,
            true,
            now,
            vec![child, moved_parent],
        ),
    );
    let both_folders = vec![
        AccessRelation {
            subject_id: principal.subject_id.clone(),
            object_type: "folder".to_string(),
            object_id: ObjectId::folder(PUBLIC_FOLDER),
            relation: "editor".to_string(),
        },
        AccessRelation {
            subject_id: principal.subject_id.clone(),
            object_type: "folder".to_string(),
            object_id: ObjectId::folder(SECRET_FOLDER),
            relation: "viewer".to_string(),
        },
    ];
    let first_revoked = evaluate_access_relations(&principal, &mut subscriptions, &both_folders);
    assert!(first_revoked.is_empty());
    // Dropping SECRET_FOLDER must revoke both because `child` held the newer
    // `moved_parent` meta and `first_revoked` must not have overwritten meta age.
    let second_revoked = evaluate_access_relations(&principal, &mut subscriptions, &relations);
    let second_revoked_docs: std::collections::HashSet<DocumentId> =
        second_revoked.into_iter().map(|(id, _)| id).collect();
    assert_eq!(
        second_revoked_docs,
        std::collections::HashSet::from([parent_id, child_id])
    );
}

// FR-ACCESS-006, FR-ACCESS-017, FR-ACCESS-019: making a document private
// immediately evicts live member and admin subscriptions without disclosing
// the private document id in `access_changed`, and revoking a direct grant on
// an already-private document likewise evicts the live subscription.
#[tokio::test]
async fn websocket_revokes_subscriptions_when_inheritance_or_private_grant_changes() {
    let server = TestServer::start().await;
    let (owner_id, _owner_token) = server.session("owner", "member").await;
    let (bob_id, bob_token) = server.session("bob", "member").await;
    let (admin_id, admin_token) = server.session("admin", "admin").await;
    grant_admin_relations(&server.state).await;
    server
        .grant(
            &SubjectId::user(owner_id),
            "folder",
            WORKSPACE_FOLDER,
            "editor",
        )
        .await;
    server
        .grant(
            &SubjectId::user(bob_id),
            "folder",
            WORKSPACE_FOLDER,
            "viewer",
        )
        .await;

    let owner = member_principal(owner_id);
    let page = crate::services::documents::create_document_service(
        &server.state,
        &owner,
        json!({
            "content_type": "page",
            "folder": PROJECTS_FOLDER,
            "title": "Team draft"
        }),
    )
    .await
    .unwrap();
    seed_page_shape(&server.state, page.id, "Original").await;

    let mut bob_socket = server.connect(&bob_token).await;
    let mut admin_socket = server.connect(&admin_token).await;
    consume_initial_access(&mut bob_socket).await;
    consume_initial_access(&mut admin_socket).await;
    let _ = subscribe_stream(&mut bob_socket, page.id).await;
    let _ = subscribe_stream(&mut admin_socket, page.id).await;

    // 1. Owner toggles `inherit = none`: both Bob and Admin lose live access
    // and neither receives `page.id` in their `access_changed` snapshot.
    let owner_backend = ServerWorkspaceBackend {
        state: &server.state,
        principal: &owner,
    };
    owner_backend
        .set_relation(SetRelationInput {
            subject_id: SubjectId::inherit(),
            object_type: "document".to_string(),
            object_id: ObjectId::document(page.id),
            relation: "none".to_string(),
        })
        .await
        .unwrap();

    for socket in [&mut bob_socket, &mut admin_socket] {
        let mut saw_error = false;
        let mut snapshot = None;
        while !saw_error || snapshot.is_none() {
            if let ClientMessage::Text(text) = next_message(socket).await {
                let message: Value = serde_json::from_str(&text).unwrap();
                match message["type"].as_str() {
                    Some("error") => {
                        assert_eq!(message["document_id"], json!(page.id));
                        assert_eq!(message["message"], json!("Document not found"));
                        saw_error = true;
                    }
                    Some("access_changed") => {
                        snapshot = Some(message);
                    }
                    _ => {}
                }
            }
        }
        let rels = snapshot.unwrap()["relations"].as_array().unwrap().clone();
        assert!(
            rels.iter().all(|rel| rel["object_id"] != json!(page.id)),
            "private document id must never leak in access_changed"
        );
    }

    // 2. Owner directly shares the private doc with Bob, Bob subscribes, then
    // Owner deletes Bob's direct grant: `apply_access_relations` must evict
    // Bob's subscription even though `page.id`'s `inherit = none` is omitted
    // from Bob's `access_changed` snapshot.
    owner_backend
        .set_relation(SetRelationInput {
            subject_id: SubjectId::user(bob_id),
            object_type: "document".to_string(),
            object_id: ObjectId::document(page.id),
            relation: "viewer".to_string(),
        })
        .await
        .unwrap();
    let granted = next_text_of_type(&mut bob_socket, "access_changed").await;
    assert!(
        granted["relations"]
            .as_array()
            .unwrap()
            .iter()
            .any(|rel| rel["subject_id"] == json!("inherit") && rel["object_id"] == json!(page.id))
    );
    let _ = subscribe_stream(&mut bob_socket, page.id).await;

    owner_backend
        .delete_relation(DeleteRelationInput {
            subject_id: SubjectId::user(bob_id),
            object_type: "document".to_string(),
            object_id: ObjectId::document(page.id),
        })
        .await
        .unwrap();

    let revoked_error = expect_error(&mut bob_socket).await;
    assert_eq!(revoked_error["document_id"], json!(page.id));
    assert_eq!(revoked_error["message"], json!("Document not found"));
    let after_revoke = next_text_of_type(&mut bob_socket, "access_changed").await;
    assert!(
        after_revoke["relations"]
            .as_array()
            .unwrap()
            .iter()
            .all(|rel| rel["object_id"] != json!(page.id))
    );

    // 3. Subfolder `inherit = none` revokes live subscriptions for pages inside it.
    let sub_page = server
        .document(json!({
            "content_type": "page",
            "folder": PROJECTS_ARCHIVE_FOLDER,
            "title": "Subfolder page"
        }))
        .await;
    seed_page_shape(&server.state, sub_page.id, "Sub").await;
    let _ = subscribe_stream(&mut bob_socket, sub_page.id).await;
    let admin = admin_principal(admin_id);
    ServerWorkspaceBackend {
        state: &server.state,
        principal: &admin,
    }
    .set_relation(SetRelationInput {
        subject_id: SubjectId::inherit(),
        object_type: "folder".to_string(),
        object_id: ObjectId::folder(PROJECTS_FOLDER),
        relation: "none".to_string(),
    })
    .await
    .unwrap();
    let sub_error = expect_error(&mut bob_socket).await;
    assert_eq!(sub_error["document_id"], json!(sub_page.id));
    assert_eq!(sub_error["message"], json!("Document not found"));

    // 4. Making a page private evicts live subscriptions on its child document,
    // a referencing blob, and an open public (`*`) WebSocket session.
    server
        .grant(&SubjectId::public(), "folder", PUBLIC_FOLDER, "viewer")
        .await;
    server
        .grant(
            &SubjectId::user(owner_id),
            "folder",
            PUBLIC_FOLDER,
            "editor",
        )
        .await;
    let public_parent = crate::services::documents::create_document_service(
        &server.state,
        &owner,
        json!({
            "content_type": "page",
            "folder": PUBLIC_FOLDER,
            "title": "Public parent"
        }),
    )
    .await
    .unwrap();
    let child_doc = crate::services::documents::create_document_service(
        &server.state,
        &owner,
        json!({
            "content_type": "checklist",
            "parent": public_parent.id.to_string(),
            "title": "Child checklist"
        }),
    )
    .await
    .unwrap();
    let ref_blob = server
        .document(json!({
            "content_type": "blob",
            "referrers": [public_parent.id.to_string()],
            "state": "stored",
            "path": "blobs/public-ref.png"
        }))
        .await;
    seed_page_shape(&server.state, public_parent.id, "Parent").await;
    seed_page_shape(&server.state, child_doc.id, "Child").await;

    let mut public_socket = server.connect_anonymous().await;
    consume_initial_access(&mut public_socket).await;
    let _ = subscribe_stream(&mut public_socket, public_parent.id).await;
    let _ = subscribe_stream(&mut bob_socket, child_doc.id).await;
    let _ = subscribe_stream(&mut bob_socket, ref_blob.id).await;

    owner_backend
        .set_relation(SetRelationInput {
            subject_id: SubjectId::inherit(),
            object_type: "document".to_string(),
            object_id: ObjectId::document(public_parent.id),
            relation: "none".to_string(),
        })
        .await
        .unwrap();

    // Anonymous subscriber on `public_parent` is evicted without leaking its id.
    let mut public_evicted = false;
    let mut public_snapshot = None;
    while !public_evicted || public_snapshot.is_none() {
        if let ClientMessage::Text(text) = next_message(&mut public_socket).await {
            let message: Value = serde_json::from_str(&text).unwrap();
            match message["type"].as_str() {
                Some("error") => {
                    assert_eq!(message["document_id"], json!(public_parent.id));
                    assert_eq!(message["message"], json!("Document not found"));
                    public_evicted = true;
                }
                Some("access_changed") => public_snapshot = Some(message),
                _ => {}
            }
        }
    }
    assert!(
        public_snapshot.unwrap()["relations"]
            .as_array()
            .unwrap()
            .iter()
            .all(|rel| rel["object_id"] != json!(public_parent.id))
    );

    // Bob's child document and referencing blob subscriptions are both evicted.
    let mut evicted_docs = std::collections::HashSet::new();
    while evicted_docs.len() < 2 {
        if let ClientMessage::Text(text) = next_message(&mut bob_socket).await {
            let message: Value = serde_json::from_str(&text).unwrap();
            if message["type"] == json!("error") {
                assert_eq!(message["message"], json!("Document not found"));
                if let Some(id) = message["document_id"].as_str() {
                    evicted_docs.insert(id.to_string());
                }
            }
        }
    }
    assert_eq!(
        evicted_docs,
        std::collections::HashSet::from([child_doc.id.to_string(), ref_blob.id.to_string()])
    );

    // No-op `deleteRelation("inherit", ...)` on a non-private doc triggers no
    // workspace-wide broadcast (`subject_reads` stays unchanged).
    let non_private = crate::services::documents::create_document_service(
        &server.state,
        &owner,
        json!({
            "content_type": "page",
            "folder": PUBLIC_FOLDER,
            "title": "Already inheriting"
        }),
    )
    .await
    .unwrap();
    let reads_before_noop = server.access.subject_reads();
    owner_backend
        .delete_relation(DeleteRelationInput {
            subject_id: SubjectId::inherit(),
            object_type: "document".to_string(),
            object_id: ObjectId::document(non_private.id),
        })
        .await
        .unwrap();
    assert_eq!(server.access.subject_reads(), reads_before_noop);
}
