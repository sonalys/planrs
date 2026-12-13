//! Trash purge, blob referrer, and pending-blob retention tests.

use chrono::Utc;
use planrs::ports::repository::{
    AccessRepository, BlobKindFilter, DocumentBatchEntry, DocumentBatchWriter, DocumentId,
    DocumentRepository, SubjectId, UploadedBlobIndex, UploadedBlobsQuery, UserId,
};
use serde_json::{Value, json};

use super::harness::with_database;

// FR-TRASH-001, DR-0006: the purge removes what is in the trash, never a
// live document that happens to sit under a trashed one.
#[tokio::test]
async fn purge_keeps_live_descendants_of_a_trashed_document() {
    with_database(|database| async move {
        let actor = UserId::new();
        let page = |parent: Option<DocumentId>| {
            let mut properties = json!({ "content_type": "page" });
            if let Some(parent) = parent {
                properties["parent"] = json!(parent.to_string());
            }
            properties
        };
        let create = async |parent: Option<DocumentId>| {
            database
                .repository
                .create_document(&page(parent))
                .await
                .unwrap()
                .id
        };
        let parent = create(None).await;
        let trashed_child = create(Some(parent)).await;
        let trashed_grandchild = create(Some(trashed_child)).await;
        let restored_child = create(Some(parent)).await;
        let restored_grandchild = create(Some(restored_child)).await;
        let unrelated = create(None).await;
        for id in [trashed_child, restored_child] {
            database
                .repository
                .set_relation(
                    &SubjectId::user(actor),
                    "document",
                    &id.to_string(),
                    "owner",
                )
                .await
                .unwrap();
        }

        assert!(
            database
                .repository
                .delete_document(parent, actor)
                .await
                .unwrap()
        );
        // Restored on its own: it and its subtree leave the trash.
        database
            .repository
            .restore_document(restored_child)
            .await
            .unwrap()
            .unwrap();
        // Created (or moved) under a parent that is already in the trash.
        let moved_in = create(Some(parent)).await;

        let purged = database
            .repository
            .purge_trashed_before(Utc::now() + chrono::Duration::seconds(1))
            .await
            .unwrap();
        assert_eq!(purged, 3);
        for id in [parent, trashed_child, trashed_grandchild] {
            assert!(!database.exists(id).await, "{id} survived the purge");
        }
        for id in [restored_child, restored_grandchild, moved_in, unrelated] {
            let summary = database.repository.get_document_summary(id).await.unwrap();
            assert!(
                summary.is_some_and(|summary| summary.deleted_at.is_none()),
                "live document {id} was purged"
            );
        }
        let relations = async |id: DocumentId| {
            database
                .repository
                .list_object_relations("document", &id.to_string())
                .await
                .unwrap()
                .len()
        };
        assert_eq!(relations(trashed_child).await, 0);
        assert_eq!(relations(restored_child).await, 1);
    })
    .await;
}

#[tokio::test]
async fn purge_leaves_documents_trashed_after_the_cutoff() {
    with_database(|database| async move {
        let actor = UserId::new();
        let id = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        assert!(
            database
                .repository
                .delete_document(id, actor)
                .await
                .unwrap()
        );
        let purged = database
            .repository
            .purge_trashed_before(Utc::now() - chrono::Duration::days(30))
            .await
            .unwrap();
        assert_eq!(purged, 0);
        assert!(database.exists(id).await);
    })
    .await;
}

/// A blob document's properties as an upload stores them (`FR-BLOB-007`).
fn blob_properties(path: &str, referrers: &[DocumentId]) -> Value {
    json!({
        "content_type": "blob",
        "media_type": "image/png",
        "size": 3,
        "sha256": path,
        "path": path,
        "referrers": referrers,
    })
}

// FR-BLOB-007, FR-BLOB-015, FR-BLOB-030
#[tokio::test]
async fn blob_paths_and_referrers_live_in_the_blob_documents() {
    with_database(|database| async move {
        let actor = UserId::new();
        let page = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        let other = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        let first_path = "a".repeat(64);
        let second_path = "b".repeat(64);
        let blob = database.insert(blob_properties(&first_path, &[page])).await;
        let trashed = database
            .insert(blob_properties(&second_path, &[page]))
            .await;
        database
            .repository
            .delete_document(trashed, actor)
            .await
            .unwrap();
        // A page that claims a path names no bytes.
        database
            .insert(json!({ "content_type": "page", "path": "c".repeat(64) }))
            .await;

        assert_eq!(
            database.repository.blob_paths().await.unwrap(),
            std::collections::HashSet::from([first_path, second_path])
        );

        let add = async |blob: DocumentId, referrer: DocumentId, limit: usize| {
            database
                .repository
                .add_blob_referrer(blob, referrer, limit)
                .await
                .unwrap()
        };
        assert!(add(blob, other, 64).await);
        // Already a referrer, no room, or not a blob: nothing changes.
        assert!(!add(blob, other, 64).await);
        assert!(!add(blob, DocumentId::new(), 2).await);
        assert!(!add(page, other, 64).await);
        let referrers = async |id: DocumentId| {
            database
                .repository
                .get_document_summary(id)
                .await
                .unwrap()
                .unwrap()
                .properties
                .get("referrers")
                .cloned()
        };
        assert_eq!(referrers(blob).await, Some(json!([page, other])));
        assert_eq!(referrers(page).await, None);

        // Concurrent requests add one referrer once.
        let third = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        let (first, second) = tokio::join!(add(blob, third, 64), add(blob, third, 64));
        assert!(first ^ second, "{first} {second}");
        assert_eq!(referrers(blob).await, Some(json!([page, other, third])));
    })
    .await;
}

// FR-BLOB-031
#[tokio::test]
async fn blob_documents_without_a_remaining_referrer_are_purged() {
    with_database(|database| async move {
        let actor = UserId::new();
        let path = "d".repeat(64);
        let gone = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        let trashed = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        let live = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        let unreferenced = database.insert(blob_properties(&path, &[gone])).await;
        let in_trash = database
            .insert(blob_properties(&path, &[gone, trashed]))
            .await;
        let shown = database.insert(blob_properties(&path, &[gone, live])).await;
        let malformed = database
            .insert(json!({ "content_type": "blob", "path": path, "referrers": ["not-an-id"] }))
            .await;
        let without = database
            .insert(json!({ "content_type": "blob", "path": path }))
            .await;
        database
            .repository
            .set_relation(
                &SubjectId::user(actor),
                "document",
                &unreferenced.to_string(),
                "owner",
            )
            .await
            .unwrap();
        database
            .repository
            .delete_document(gone, actor)
            .await
            .unwrap();
        database
            .repository
            .purge_trashed_before(Utc::now() + chrono::Duration::seconds(1))
            .await
            .unwrap();
        database
            .repository
            .delete_document(trashed, actor)
            .await
            .unwrap();

        // Too young to go.
        let purged = database
            .repository
            .purge_unreferenced_blobs(Utc::now() - chrono::Duration::hours(1))
            .await
            .unwrap();
        assert_eq!(purged, 0);

        let purged = database
            .repository
            .purge_unreferenced_blobs(Utc::now() + chrono::Duration::seconds(1))
            .await
            .unwrap();
        assert_eq!(purged, 3);
        for id in [unreferenced, malformed, without] {
            assert!(!database.exists(id).await, "{id} was kept");
        }
        for id in [in_trash, shown, trashed, live] {
            assert!(database.exists(id).await, "{id} was purged");
        }
        // FR-BLOB-016: the blobs that stay forget the referrers that are gone.
        let referrers = async |id: DocumentId| {
            database
                .repository
                .get_document_summary(id)
                .await
                .unwrap()
                .unwrap()
                .properties["referrers"]
                .clone()
        };
        assert_eq!(referrers(in_trash).await, json!([trashed]));
        assert_eq!(referrers(shown).await, json!([live]));
        // The delete trigger took the blob's grants with it.
        let relations = database
            .repository
            .list_object_relations("document", &unreferenced.to_string())
            .await
            .unwrap();
        assert!(relations.is_empty());
    })
    .await;
}

// FR-BLOB-018, FR-BLOB-032
#[tokio::test]
async fn pending_blob_documents_are_filled_once_and_expire() {
    with_database(|database| async move {
        let actor = UserId::new();
        let page = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        let pending = || json!({ "content_type": "blob", "state": "pending", "referrers": [page] });
        let first = database.insert(pending()).await;
        let second = database.insert(pending()).await;
        let path = "e".repeat(64);
        let stored = json!({ "state": "stored", "path": path, "sha256": path, "size": 3 });

        let fill = async |id: DocumentId| {
            database
                .repository
                .fill_pending_blob(id, actor, &stored)
                .await
                .unwrap()
        };
        // Of two uploads into one pending document, one fills it.
        let (one, other) = tokio::join!(fill(first), fill(first));
        assert!(one ^ other, "{one} {other}");
        // A stored blob or a page is no pending blob.
        assert!(!fill(first).await);
        assert!(!fill(page).await);
        let filled = database
            .repository
            .get_document_summary(first)
            .await
            .unwrap()
            .unwrap()
            .properties;
        assert_eq!(filled["state"], json!("stored"));
        assert_eq!(filled["path"], json!(path));
        assert_eq!(filled["referrers"], json!([page]));
        assert!(
            database
                .repository
                .blob_paths()
                .await
                .unwrap()
                .contains(&path)
        );

        // Only pending documents older than the cutoff go.
        let purged = database
            .repository
            .purge_pending_blobs(Utc::now() - chrono::Duration::hours(1))
            .await
            .unwrap();
        assert_eq!(purged, 0);
        let purged = database
            .repository
            .purge_pending_blobs(Utc::now() + chrono::Duration::seconds(1))
            .await
            .unwrap();
        assert_eq!(purged, 1);
        assert!(!database.exists(second).await);
        assert!(database.exists(first).await);
        assert!(database.exists(page).await);
    })
    .await;
}

// FR-TRASH-001, FR-ACCESS-003, NFR-WS-005: Postgres ancestor CTE, referencing
// blob lookup, trashed property-update guard, and atomic owner protection.
#[tokio::test]
async fn postgres_rebac_queries_and_guards() {
    with_database(|database| async move {
        let actor = UserId::new();
        let root = database
            .seed(actor, json!({ "content_type": "page" }))
            .await;
        let child = database
            .seed(actor, json!({ "content_type": "page", "parent": root }))
            .await;
        let grandchild = database
            .seed(actor, json!({ "content_type": "page", "parent": child }))
            .await;
        let path = "f".repeat(64);
        let blob = database.insert(blob_properties(&path, &[grandchild])).await;

        let ancestors = database
            .repository
            .get_document_summaries_with_ancestors(&[grandchild], 25)
            .await
            .unwrap();
        let ancestor_ids: std::collections::HashSet<DocumentId> =
            ancestors.into_iter().map(|summary| summary.id).collect();
        assert_eq!(
            ancestor_ids,
            std::collections::HashSet::from([root, child, grandchild])
        );

        let blobs = database
            .repository
            .list_referencing_blob_ids(&[grandchild])
            .await
            .unwrap();
        assert_eq!(blobs, vec![blob]);

        // Atomic owner protection and batched subject/relation checks.
        let owner = SubjectId::user(actor);
        let other = SubjectId::user(UserId::new());
        let doc_key = root.to_string();
        database
            .repository
            .set_relation(&owner, "document", &doc_key, "owner")
            .await
            .unwrap();
        assert!(
            !database
                .repository
                .set_non_owner_relation(&owner, "document", &doc_key, "viewer")
                .await
                .unwrap()
        );
        assert_eq!(
            database
                .repository
                .delete_non_owner_relation(&owner, "document", &doc_key)
                .await
                .unwrap(),
            planrs::ports::repository::DeleteRelationOutcome::ProtectedOwner
        );
        assert!(
            database
                .repository
                .has_relation(
                    &[owner.clone(), other.clone()],
                    "document",
                    &doc_key,
                    "owner"
                )
                .await
                .unwrap()
        );
        let previous = database
            .repository
            .transfer_owner("document", &doc_key, &other)
            .await
            .unwrap();
        assert_eq!(previous, vec![owner]);

        // Trashed documents refuse `update_document_properties`, and
        // `delete_document_returning_ids` / `restore_document_returning_ids`
        // return the affected subtree in one CTE.
        let deleted_ids = database
            .repository
            .delete_document_returning_ids(root, actor)
            .await
            .unwrap();
        assert_eq!(
            deleted_ids
                .into_iter()
                .collect::<std::collections::HashSet<_>>(),
            std::collections::HashSet::from([root, child, grandchild])
        );
        assert!(
            database
                .repository
                .update_document_properties(root, &json!({ "title": "After trash" }))
                .await
                .unwrap()
                .is_none()
        );
        let (restored, restored_ids) = database
            .repository
            .restore_document_returning_ids(root)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(restored.id, root);
        assert_eq!(
            restored_ids
                .into_iter()
                .collect::<std::collections::HashSet<_>>(),
            std::collections::HashSet::from([root, child, grandchild])
        );
    })
    .await;
}

// FR-BLOB-050, FR-BLOB-051, FR-BLOB-052, FR-BLOB-053, FR-BLOB-054, NFR-BLOB-003
#[tokio::test]
async fn uploaded_blobs_projection_supports_indexed_search_pagination_and_cascade_purge() {
    use sqlx::Row;

    with_database(|database| async move {
        let alice = UserId::new();
        let bob = UserId::new();
        let alice_page = database
            .seed(alice, json!({ "content_type": "page" }))
            .await;
        let bob_page = database.seed(bob, json!({ "content_type": "page" })).await;

        let make_blob_entry = |id: DocumentId,
                               owner_id: UserId,
                               page: DocumentId,
                               name: &str,
                               media_type: &str,
                               size: u64,
                               sha: &str,
                               index: bool| {
            let mut properties = json!({
                "content_type": "blob",
                "state": "stored",
                "media_type": media_type,
                "size": size,
                "sha256": sha,
                "path": sha,
                "referrers": [page],
            });
            if !name.is_empty() {
                properties["name"] = json!(name);
            }
            DocumentBatchEntry {
                id,
                source: None,
                properties,
                update: None,
                relations: Vec::new(),
                uploaded_blob: index.then(|| UploadedBlobIndex {
                    owner_id,
                    name: name.to_string(),
                    media_type: media_type.to_string(),
                    size,
                    sha256: sha.to_string(),
                }),
            }
        };

        let img1 = DocumentId::new();
        let doc1 = DocumentId::new();
        let wild = DocumentId::new();
        let wild_distractor = DocumentId::new();
        let preview = DocumentId::new();
        let bob_img = DocumentId::new();

        database
            .repository
            .apply_document_batch(
                alice,
                &[
                    make_blob_entry(
                        img1,
                        alice,
                        alice_page,
                        "Architecture Diagram.png",
                        "image/png",
                        1024,
                        &"1".repeat(64),
                        true,
                    ),
                    make_blob_entry(
                        doc1,
                        alice,
                        alice_page,
                        "Quarterly Report.pdf",
                        "application/pdf",
                        2048,
                        &"2".repeat(64),
                        true,
                    ),
                    make_blob_entry(
                        wild,
                        alice,
                        alice_page,
                        "100%_budget\\final.webp",
                        "image/webp",
                        512,
                        &"3".repeat(64),
                        true,
                    ),
                    // Distractor that would match if `%` or `_` were unescaped wildcards.
                    make_blob_entry(
                        wild_distractor,
                        alice,
                        alice_page,
                        "1000-budget\\final.webp",
                        "image/webp",
                        513,
                        &"7".repeat(64),
                        true,
                    ),
                    // Link-preview thumbnail (`uploaded_blob: None`) excluded from index.
                    make_blob_entry(
                        preview,
                        alice,
                        alice_page,
                        "og-preview.png",
                        "image/png",
                        300,
                        &"4".repeat(64),
                        false,
                    ),
                    make_blob_entry(
                        bob_img,
                        bob,
                        bob_page,
                        "Bob Secret.png",
                        "image/png",
                        999,
                        &"5".repeat(64),
                        true,
                    ),
                ],
            )
            .await
            .unwrap();

        // Pending blob filled via `fill_pending_blob` is atomically indexed.
        let pending = database
            .insert(json!({
                "content_type": "blob",
                "state": "pending",
                "name": "Offline Capture.jpeg",
                "media_type": "image/jpeg",
                "referrers": [alice_page],
            }))
            .await;
        assert!(
            database
                .repository
                .fill_pending_blob(
                    pending,
                    alice,
                    &json!({
                        "state": "stored",
                        "path": "6".repeat(64),
                        "sha256": "6".repeat(64),
                        "size": 777,
                    }),
                )
                .await
                .unwrap()
        );

        // Owner isolation + link-preview exclusion: Alice has 5 indexed blobs.
        let all = database
            .repository
            .list_uploaded_blobs(&UploadedBlobsQuery {
                owner_id: alice,
                kind: BlobKindFilter::All,
                search_tokens: Vec::new(),
                before: None,
                limit: 10,
            })
            .await
            .unwrap();
        assert_eq!(all.len(), 5);
        assert!(all.iter().all(|row| row.id != preview && row.id != bob_img));

        // Image filter returns 4 image/* rows.
        let images = database
            .repository
            .list_uploaded_blobs(&UploadedBlobsQuery {
                owner_id: alice,
                kind: BlobKindFilter::Image,
                search_tokens: Vec::new(),
                before: None,
                limit: 10,
            })
            .await
            .unwrap();
        assert_eq!(images.len(), 4);
        assert!(
            images
                .iter()
                .all(|row| row.media_type.starts_with("image/"))
        );

        // Keyset pagination traverses deterministically without overlap.
        let page1 = database
            .repository
            .list_uploaded_blobs(&UploadedBlobsQuery {
                owner_id: alice,
                kind: BlobKindFilter::All,
                search_tokens: Vec::new(),
                before: None,
                limit: 2,
            })
            .await
            .unwrap();
        assert_eq!(page1.len(), 2);
        let cursor = (page1[1].created_at, page1[1].id);
        let page2 = database
            .repository
            .list_uploaded_blobs(&UploadedBlobsQuery {
                owner_id: alice,
                kind: BlobKindFilter::All,
                search_tokens: Vec::new(),
                before: Some(cursor),
                limit: 10,
            })
            .await
            .unwrap();
        assert_eq!(page2.len(), 3);
        let combined: std::collections::HashSet<DocumentId> =
            page1.iter().chain(&page2).map(|row| row.id).collect();
        assert_eq!(
            combined,
            std::collections::HashSet::from([img1, doc1, wild, wild_distractor, pending])
        );

        // Multi-token trigram search + LIKE wildcard escaping (`%`, `_`, `\`).
        let found_pdf = database
            .repository
            .list_uploaded_blobs(&UploadedBlobsQuery {
                owner_id: alice,
                kind: BlobKindFilter::All,
                search_tokens: vec!["quarterly".to_string(), "pdf".to_string()],
                before: None,
                limit: 10,
            })
            .await
            .unwrap();
        assert_eq!(found_pdf.len(), 1);
        assert_eq!(found_pdf[0].id, doc1);

        let found_wild = database
            .repository
            .list_uploaded_blobs(&UploadedBlobsQuery {
                owner_id: alice,
                kind: BlobKindFilter::Image,
                search_tokens: vec!["100%_budget\\final".to_string()],
                before: None,
                limit: 10,
            })
            .await
            .unwrap();
        assert_eq!(found_wild.len(), 1);
        assert_eq!(found_wild[0].id, wild);

        // NFR-BLOB-003: verify PostgreSQL plans index scans on all three indexes
        // (owner/recency covering, partial image covering, and GIN trigram).
        let mut tx = database.pool.begin().await.unwrap();
        sqlx::query("SET LOCAL enable_seqscan = off")
            .execute(&mut *tx)
            .await
            .unwrap();

        let explain_all: Value = sqlx::query(
            "EXPLAIN (FORMAT JSON) \
             SELECT document_id, name, media_type, size, sha256, created_at \
             FROM uploaded_blobs WHERE owner_id = $1 \
             ORDER BY created_at DESC, document_id DESC LIMIT 25",
        )
        .bind(alice.as_uuid())
        .fetch_one(&mut *tx)
        .await
        .unwrap()
        .get(0);
        let plan_all = explain_all.to_string();
        assert!(
            plan_all.contains("uploaded_blobs_owner_recent_idx"),
            "expected covering owner/recency index scan, got: {plan_all}"
        );

        let explain_img: Value = sqlx::query(
            "EXPLAIN (FORMAT JSON) \
             SELECT document_id, name, media_type, size, sha256, created_at \
             FROM uploaded_blobs WHERE owner_id = $1 AND is_image \
             ORDER BY created_at DESC, document_id DESC LIMIT 25",
        )
        .bind(alice.as_uuid())
        .fetch_one(&mut *tx)
        .await
        .unwrap()
        .get(0);
        let plan_img = explain_img.to_string();
        assert!(
            plan_img.contains("uploaded_blobs_owner_images_recent_idx"),
            "expected partial image covering index scan, got: {plan_img}"
        );

        let explain_keyset: Value = sqlx::query(
            "EXPLAIN (FORMAT JSON) \
             SELECT document_id, name, media_type, size, sha256, created_at \
             FROM uploaded_blobs \
             WHERE owner_id = $1 AND (created_at, document_id) < ($2, $3) \
             ORDER BY created_at DESC, document_id DESC LIMIT 25",
        )
        .bind(alice.as_uuid())
        .bind(cursor.0)
        .bind(cursor.1.as_uuid())
        .fetch_one(&mut *tx)
        .await
        .unwrap()
        .get(0);
        let plan_keyset = explain_keyset.to_string();
        assert!(
            plan_keyset.contains("uploaded_blobs_owner_recent_idx"),
            "expected keyset covering index scan, got: {plan_keyset}"
        );

        let explain_trgm: Value = sqlx::query(
            "EXPLAIN (FORMAT JSON) \
             SELECT document_id, name, media_type, size, sha256, created_at \
             FROM uploaded_blobs WHERE search_text LIKE $1 \
             ORDER BY created_at DESC, document_id DESC LIMIT 25",
        )
        .bind("%architecture%")
        .fetch_one(&mut *tx)
        .await
        .unwrap()
        .get(0);
        let plan_trgm = explain_trgm.to_string();
        assert!(
            plan_trgm.contains("uploaded_blobs_search_trgm_idx"),
            "expected GIN trigram index scan, got: {plan_trgm}"
        );
        tx.rollback().await.unwrap();

        // FR-BLOB-054: ON DELETE CASCADE removes `uploaded_blobs` rows when
        // maintenance purges unreferenced blob documents.
        database
            .repository
            .delete_document(alice_page, alice)
            .await
            .unwrap();
        database
            .repository
            .purge_trashed_before(Utc::now() + chrono::Duration::seconds(1))
            .await
            .unwrap();
        let purged = database
            .repository
            .purge_unreferenced_blobs(Utc::now() + chrono::Duration::seconds(1))
            .await
            .unwrap();
        assert_eq!(purged, 6);

        let remaining = database
            .repository
            .list_uploaded_blobs(&UploadedBlobsQuery {
                owner_id: alice,
                kind: BlobKindFilter::All,
                search_tokens: Vec::new(),
                before: None,
                limit: 10,
            })
            .await
            .unwrap();
        assert!(remaining.is_empty());

        // Bob's upload is untouched.
        let bob_rows = database
            .repository
            .list_uploaded_blobs(&UploadedBlobsQuery {
                owner_id: bob,
                kind: BlobKindFilter::All,
                search_tokens: Vec::new(),
                before: None,
                limit: 10,
            })
            .await
            .unwrap();
        assert_eq!(bob_rows.len(), 1);
        assert_eq!(bob_rows[0].id, bob_img);
    })
    .await;
}
