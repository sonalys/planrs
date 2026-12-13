//! Scheduled automations and member mention projection tests.

use chrono::Utc;
use planrs::{
    adapters::postgres::PostgresRepository,
    crdt::CrdtDocument,
    ports::repository::{
        DocumentBatchEntry, DocumentBatchWriter, DocumentId, DocumentRepository, UserId,
    },
};
use serde_json::{Value, json};
use sqlx::PgPool;

use super::harness::{edit_as, edit_of, with_database};

/// An update, as CRDT client `client`, that registers `member` among the
/// members the document tags, or with `tagged` false takes them out.
fn mention_as(client: u64, state: &[u8], member: UserId, tagged: bool) -> Vec<u8> {
    use yrs::{Map as _, ReadTxn as _, Transact as _, updates::decoder::Decode as _};
    let peer = yrs::Doc::with_client_id(client);
    let mentions = peer.get_or_insert_map(planrs::crdt::MENTIONS_ROOT);
    peer.transact_mut()
        .apply_update(yrs::Update::decode_v1(state).unwrap())
        .unwrap();
    let before = peer.transact().state_vector();
    if tagged {
        mentions.insert(&mut peer.transact_mut(), member.to_string(), true);
    } else {
        mentions.remove(&mut peer.transact_mut(), &member.to_string());
    }
    peer.transact().encode_state_as_update_v1(&before)
}

/// The documents that tag `member`, newest first, with when they did.
async fn tagging(
    repository: &PostgresRepository,
    member: UserId,
) -> Vec<(DocumentId, chrono::DateTime<Utc>)> {
    repository
        .list_documents_mentioning(member, None, 50)
        .await
        .unwrap()
        .into_iter()
        .map(|entry| (entry.document.id, entry.mentioned_at))
        .collect()
}

// FR-COLLAB-031: whom a document tags is stored with the update that
// changes it and survives a restart; a member still tagged keeps when they
// were first tagged; a copy and a batch document tag whom their state
// does; a document in trash is not listed.
#[tokio::test]
async fn who_a_document_tags_is_stored_with_the_update_that_changes_it() {
    with_database(|database| async move {
        let (author, ann, bob) = (UserId::new(), UserId::new(), UserId::new());
        let id = database
            .seed(author, json!({ "content_type": "page" }))
            .await;
        let tag = |state: Vec<u8>, member, tagged| mention_as(51, &state, member, tagged);
        database
            .repository
            .append_update(id, author, &tag(database.state(id).await, ann, true))
            .await
            .unwrap()
            .unwrap();
        let tagged_ann = tagging(&database.repository, ann).await;
        assert_eq!(
            tagged_ann.iter().map(|(id, _)| *id).collect::<Vec<_>>(),
            [id]
        );

        // Tagging Bob keeps when Ann was tagged.
        database
            .repository
            .append_update(id, author, &tag(database.state(id).await, bob, true))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(tagging(&database.repository, ann).await, tagged_ann);
        assert_eq!(tagging(&database.repository, bob).await.len(), 1);

        // Untagging Ann takes her out; a property change leaves Bob.
        database
            .repository
            .append_update(id, author, &tag(database.state(id).await, ann, false))
            .await
            .unwrap()
            .unwrap();
        database
            .repository
            .append_update(
                id,
                author,
                &edit_as(52, &database.state(id).await, "title", "Retitled"),
            )
            .await
            .unwrap()
            .unwrap();
        assert!(tagging(&database.repository, ann).await.is_empty());
        assert_eq!(tagging(&database.repository, bob).await.len(), 1);

        // A copy tags whom its source does, and so does a batch document
        // whose update tags someone.
        let copy = DocumentId::new();
        database
            .repository
            .clone_document_with_id(id, copy, &json!({}))
            .await
            .unwrap()
            .unwrap();
        let batched = DocumentId::new();
        database
            .repository
            .apply_document_batch(
                author,
                &[DocumentBatchEntry {
                    id: batched,
                    source: None,
                    properties: json!({ "content_type": "page" }),
                    update: Some(mention_as(
                        61,
                        &CrdtDocument::new().encode_state(),
                        ann,
                        true,
                    )),
                    relations: Vec::new(),
                    uploaded_blob: None,
                }],
            )
            .await
            .unwrap();
        let restarted = database.restarted().await;
        let mut tagging_bob = tagging(&restarted, bob)
            .await
            .into_iter()
            .map(|(id, _)| id)
            .collect::<Vec<_>>();
        tagging_bob.sort();
        let mut expected = vec![id, copy];
        expected.sort();
        assert_eq!(tagging_bob, expected);
        assert_eq!(
            tagging(&restarted, ann)
                .await
                .into_iter()
                .map(|(id, _)| id)
                .collect::<Vec<_>>(),
            [batched]
        );

        // In trash, the copy is not listed.
        assert!(restarted.delete_document(copy, author).await.unwrap());
        assert_eq!(
            tagging(&restarted, bob)
                .await
                .into_iter()
                .map(|(id, _)| id)
                .collect::<Vec<_>>(),
            [id]
        );
    })
    .await;
}

/// An update, as CRDT client `client`, that registers `member` among the
/// members who commented on the document, or with `commented` false takes
/// them out.
fn commenter_as(client: u64, state: &[u8], member: UserId, commented: bool) -> Vec<u8> {
    use yrs::{Map as _, ReadTxn as _, Transact as _, updates::decoder::Decode as _};
    let peer = yrs::Doc::with_client_id(client);
    let commenters = peer.get_or_insert_map(planrs::crdt::COMMENTERS_ROOT);
    peer.transact_mut()
        .apply_update(yrs::Update::decode_v1(state).unwrap())
        .unwrap();
    let before = peer.transact().state_vector();
    if commented {
        commenters.insert(&mut peer.transact_mut(), member.to_string(), true);
    } else {
        commenters.remove(&mut peer.transact_mut(), &member.to_string());
    }
    peer.transact().encode_state_as_update_v1(&before)
}

/// The documents where `member` has commented, newest first, with when they did.
async fn commented_by(
    repository: &PostgresRepository,
    member: UserId,
) -> Vec<(DocumentId, chrono::DateTime<Utc>)> {
    repository
        .list_documents_commented_by(member, None, 50)
        .await
        .unwrap()
        .into_iter()
        .map(|entry| (entry.document.id, entry.commented_at))
        .collect()
}

// FR-COLLAB-089: who commented on a document is stored with the update that
// changes it and survives a restart; a member still recorded keeps when they
// were first recorded; a copy and a batch document carry whom their state
// records; a document in trash is not listed.
#[tokio::test]
async fn who_commented_on_a_document_is_stored_with_the_update_that_changes_it() {
    with_database(|database| async move {
        let (author, ann, bob) = (UserId::new(), UserId::new(), UserId::new());
        let id = database
            .seed(author, json!({ "content_type": "page" }))
            .await;
        let mark = |state: Vec<u8>, member, active| commenter_as(71, &state, member, active);
        database
            .repository
            .append_update(id, author, &mark(database.state(id).await, ann, true))
            .await
            .unwrap()
            .unwrap();
        let ann_first = commented_by(&database.repository, ann).await;
        assert_eq!(
            ann_first.iter().map(|(id, _)| *id).collect::<Vec<_>>(),
            [id]
        );

        // Recording Bob keeps when Ann was first recorded.
        database
            .repository
            .append_update(id, author, &mark(database.state(id).await, bob, true))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(commented_by(&database.repository, ann).await, ann_first);
        assert_eq!(commented_by(&database.repository, bob).await.len(), 1);

        // Removing Ann takes her out; an unrelated property change leaves Bob.
        database
            .repository
            .append_update(id, author, &mark(database.state(id).await, ann, false))
            .await
            .unwrap()
            .unwrap();
        database
            .repository
            .append_update(
                id,
                author,
                &edit_as(72, &database.state(id).await, "title", "Retitled"),
            )
            .await
            .unwrap()
            .unwrap();
        assert!(commented_by(&database.repository, ann).await.is_empty());
        assert_eq!(commented_by(&database.repository, bob).await.len(), 1);

        // A copy carries whom its source records, and so do both a new batch
        // document with an update and a batch-cloned document (`source: Some`).
        let copy = DocumentId::new();
        database
            .repository
            .clone_document_with_id(id, copy, &json!({}))
            .await
            .unwrap()
            .unwrap();
        let batch_cloned = DocumentId::new();
        let batched = DocumentId::new();
        database
            .repository
            .apply_document_batch(
                author,
                &[
                    DocumentBatchEntry {
                        id: batch_cloned,
                        source: Some(id),
                        properties: json!({}),
                        update: None,
                        relations: Vec::new(),
                        uploaded_blob: None,
                    },
                    DocumentBatchEntry {
                        id: batched,
                        source: None,
                        properties: json!({ "content_type": "page" }),
                        update: Some(commenter_as(
                            81,
                            &CrdtDocument::new().encode_state(),
                            ann,
                            true,
                        )),
                        relations: Vec::new(),
                        uploaded_blob: None,
                    },
                ],
            )
            .await
            .unwrap();
        let restarted = database.restarted().await;
        let bob_entries = commented_by(&restarted, bob).await;
        let mut bob_docs = bob_entries.iter().map(|(id, _)| *id).collect::<Vec<_>>();
        bob_docs.sort();
        let mut expected = vec![id, copy, batch_cloned];
        expected.sort();
        assert_eq!(bob_docs, expected);
        assert_eq!(
            commented_by(&restarted, ann)
                .await
                .into_iter()
                .map(|(id, _)| id)
                .collect::<Vec<_>>(),
            [batched]
        );

        // Keyset cursor pagination directly against Postgres returns every row
        // in deterministic `(commented_at DESC, document_id DESC)` order.
        let page1 = restarted
            .list_documents_commented_by(bob, None, 1)
            .await
            .unwrap();
        assert_eq!(page1.len(), 1);
        let page2 = restarted
            .list_documents_commented_by(
                bob,
                Some((page1[0].commented_at, page1[0].document.id)),
                1,
            )
            .await
            .unwrap();
        assert_eq!(page2.len(), 1);
        let page3 = restarted
            .list_documents_commented_by(
                bob,
                Some((page2[0].commented_at, page2[0].document.id)),
                2,
            )
            .await
            .unwrap();
        assert_eq!(page3.len(), 1);
        let paged_ids = [
            page1[0].document.id,
            page2[0].document.id,
            page3[0].document.id,
        ];
        let full_ids: Vec<DocumentId> = bob_entries.iter().map(|(doc_id, _)| *doc_id).collect();
        assert_eq!(paged_ids.as_slice(), full_ids.as_slice());

        // In trash, the copy is not listed; restoring it brings it back.
        assert!(restarted.delete_document(copy, author).await.unwrap());
        let mut bob_after_trash = commented_by(&restarted, bob)
            .await
            .into_iter()
            .map(|(doc_id, _)| doc_id)
            .collect::<Vec<_>>();
        bob_after_trash.sort();
        let mut expected_after_trash = vec![id, batch_cloned];
        expected_after_trash.sort();
        assert_eq!(bob_after_trash, expected_after_trash);

        assert!(restarted.restore_document(copy).await.unwrap().is_some());
        let mut bob_after_restore = commented_by(&restarted, bob)
            .await
            .into_iter()
            .map(|(doc_id, _)| doc_id)
            .collect::<Vec<_>>();
        bob_after_restore.sort();
        assert_eq!(bob_after_restore, expected);

        // Removing the *last* commenter (`$10 = '{}'::uuid[]`) empties the
        // document's rows, and re-commenting afterwards records a newer time.
        restarted
            .append_update(id, author, &mark(database.state(id).await, bob, false))
            .await
            .unwrap()
            .unwrap();
        assert!(
            !commented_by(&restarted, bob)
                .await
                .iter()
                .any(|(doc_id, _)| *doc_id == id)
        );
        restarted
            .append_update(id, author, &mark(database.state(id).await, ann, true))
            .await
            .unwrap()
            .unwrap();
        let ann_recommented = commented_by(&restarted, ann)
            .await
            .into_iter()
            .find(|(doc_id, _)| *doc_id == id)
            .expect("ann re-commented on id");
        assert!(ann_recommented.1 > ann_first[0].1);
    })
    .await;
}

/// An automation that stamps `Stamp` with `"done"`, every `every_minutes`.
fn stamp(every_minutes: u32) -> Value {
    json!({
        "name": "Stamp",
        "context": { "stamp": { "kind": "property", "name": "Stamp" } },
        "when": [{ "kind": "schedule", "every_minutes": every_minutes }],
        "then": [{ "kind": "set", "handle": "stamp", "value": "\"done\"" }]
    })
}

// FR-AUTO-065, DR-0064: a cron schedule is projected with its next time
// computed in Rust, and a claim moves it to the pattern's next time after
// now, once however many were missed.
#[tokio::test]
async fn cron_schedules_are_projected_and_claimed_from_their_pattern() {
    with_database(|database| async move {
        let ann = UserId::new();
        let id = database.seed(ann, json!({ "content_type": "page" })).await;
        let repository = &database.repository;
        let mut daily = stamp(60);
        daily["when"] = json!([{ "kind": "schedule", "cron": "15 6 * * *", "time_zone": "UTC" }]);
        let state = database.state(id).await;
        let mut document = CrdtDocument::restore(&state, &[]).unwrap();
        let before = document.state_vector();
        document.set_automation("daily", &daily).unwrap();
        repository
            .append_update(id, ann, &document.encode_state_since(&before))
            .await
            .unwrap()
            .unwrap();

        let listed = repository.list_document_automations(id).await.unwrap();
        assert_eq!(listed.len(), 1);
        let due = listed[0].next_run_at.expect("the pattern's next time");
        assert_eq!(due.format("%H:%M").to_string(), "06:15");
        assert!(due > Utc::now() && due <= Utc::now() + chrono::Duration::days(1));
        assert_eq!(
            (listed[0].every_minutes, &listed[0].schedule_error),
            (None, &None)
        );

        // Claimed three days late: run once, next at 06:15 after now.
        let late = due + chrono::Duration::days(3) + chrono::Duration::hours(1);
        let claimed = repository.claim_due_automations(late, 64).await.unwrap();
        assert_eq!(claimed.len(), 1);
        assert_eq!(claimed[0].automation_id, "daily");
        let after = repository.list_document_automations(id).await.unwrap();
        assert_eq!(after[0].next_run_at, Some(due + chrono::Duration::days(4)));
        assert!(
            repository
                .claim_due_automations(late, 64)
                .await
                .unwrap()
                .is_empty()
        );

        // FR-AUTO-069: a row an older version could not schedule is read
        // again and runs.
        sqlx::query(
            "UPDATE document_automations SET next_run_at = NULL, schedule_error = 'unknown zone' \
             WHERE document_id = $1",
        )
        .bind(id.as_uuid())
        .execute(&database.pool)
        .await
        .unwrap();
        assert_eq!(
            repository
                .reschedule_unreadable_automations(late)
                .await
                .unwrap(),
            1
        );
        let again = repository.list_document_automations(id).await.unwrap();
        assert_eq!(again[0].schedule_error, None);
        assert_eq!(again[0].next_run_at, Some(due + chrono::Duration::days(4)));
        assert!(again[0].anchor_at.is_some());
    })
    .await;
}

/// The update a client sends after saving the automation `id` on a copy of
/// `state`, or removing it for `None`.
fn automation_of(state: &[u8], id: &str, definition: Option<&Value>) -> Vec<u8> {
    let mut document = CrdtDocument::restore(state, &[]).unwrap();
    let before = document.state_vector();
    match definition {
        Some(definition) => document.set_automation(id, definition).unwrap(),
        None => assert!(document.remove_automation(id)),
    }
    document.encode_state_since(&before)
}

/// `(automation_id, author_id, every_minutes, next_run_at)` of a document's
/// projected automations, read from the table.
async fn projected(
    pool: &PgPool,
    id: DocumentId,
) -> Vec<(String, uuid::Uuid, i32, chrono::DateTime<Utc>)> {
    sqlx::query_as(
        "SELECT automation_id, author_id, every_minutes, next_run_at \
         FROM document_automations WHERE document_id = $1 ORDER BY automation_id",
    )
    .bind(id.as_uuid())
    .fetch_all(pool)
    .await
    .unwrap()
}

// DR-0074 package E4a (FR-AUTO-021, FR-AUTO-152): an automation stored
// with rules whose header holds a schedule is projected from the stored
// document, whose page the load declares, its interval as `every` names it.
#[tokio::test]
async fn a_rule_on_a_schedule_is_projected() {
    with_database(|database| async move {
        let ann = UserId::new();
        let id = database.seed(ann, json!({ "content_type": "page" })).await;
        let page = id.to_string();
        let mut client = CrdtDocument::restore(&database.state(id).await, &[]).unwrap();
        client.declare_page(&page).unwrap();
        let before = client.state_vector();
        let stamp = client
            .create_property(&page, "Stamp", &json!({ "type": "integer", "value": 0 }), 1)
            .unwrap();
        let rules = json!({
            "name": "Hourly",
            "rules": [{
                "on": "<expression v=\"1\">every(time.hour)</expression>",
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": page, "property": stamp } },
                    "value": "<expression v=\"1\">1</expression>"
                }]
            }]
        });
        client.set_automation("hourly", &rules).unwrap();
        database
            .repository
            .append_update(id, ann, &client.encode_state_since(&before))
            .await
            .unwrap()
            .unwrap();
        let saved = projected(&database.pool, id).await;
        assert_eq!(saved.len(), 1, "{saved:?}");
        assert_eq!(
            (saved[0].0.as_str(), saved[0].1, saved[0].2),
            ("hourly", ann.as_uuid(), 60)
        );
    })
    .await;
}

// FR-AUTO-021: what a document schedules is stored with the update that
// changes its automations: the author is whoever last changed a
// definition, and an update that leaves it keeps its author and its next
// run; a removed automation is no longer stored. A copy and a batch
// document schedule what their state does.
// FR-AUTO-023, FR-AUTO-024: a due automation is claimed once, a row
// another claim holds is skipped rather than waited for, a claim moves the
// next run one interval past the claim however many were missed, and a
// document in trash has none claimed.
// FR-AUTO-020, FR-AUTO-025: a run stores the author's update and its
// result is listed.
#[tokio::test]
async fn scheduled_automations_are_projected_and_claimed_once() {
    with_database(|database| async move {
        let (ann, bob) = (UserId::new(), UserId::new());
        let id = database.seed(ann, json!({ "content_type": "page" })).await;
        let repository = &database.repository;
        repository
            .append_update(
                id,
                ann,
                &automation_of(&database.state(id).await, "stamp", Some(&stamp(60))),
            )
            .await
            .unwrap()
            .unwrap();
        let saved = projected(&database.pool, id).await;
        assert_eq!(saved.len(), 1);
        assert_eq!(
            (saved[0].0.as_str(), saved[0].1, saved[0].2),
            ("stamp", ann.as_uuid(), 60)
        );
        let first_run = saved[0].3;

        // Bob's property change leaves Ann's automation as it was.
        repository
            .append_update(
                id,
                bob,
                &edit_of(&database.state(id).await, "title", json!("Retitled")),
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(projected(&database.pool, id).await, saved);

        // Bob saving another automation changes the register but not Ann's
        // definition: hers keeps its author and next run. So does Bob
        // removing his again.
        repository
            .append_update(
                id,
                bob,
                &automation_of(&database.state(id).await, "zeta", Some(&stamp(1440))),
            )
            .await
            .unwrap()
            .unwrap();
        let both = projected(&database.pool, id).await;
        assert_eq!(both.len(), 2);
        assert_eq!(both[0], saved[0]);
        assert_eq!((both[1].0.as_str(), both[1].1), ("zeta", bob.as_uuid()));
        repository
            .append_update(
                id,
                bob,
                &automation_of(&database.state(id).await, "zeta", None),
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(projected(&database.pool, id).await, saved);

        // Bob changes the definition: his, one interval after his update.
        repository
            .append_update(
                id,
                bob,
                &automation_of(&database.state(id).await, "stamp", Some(&stamp(30))),
            )
            .await
            .unwrap()
            .unwrap();
        let changed = projected(&database.pool, id).await;
        assert_eq!((changed[0].1, changed[0].2), (bob.as_uuid(), 30));
        assert!(changed[0].3 < first_run);
        let due = changed[0].3;

        // Not due yet.
        assert!(
            repository
                .claim_due_automations(due - chrono::Duration::seconds(1), 64)
                .await
                .unwrap()
                .is_empty()
        );
        // A row another claim holds is skipped, not waited for.
        let mut holder = database.pool.begin().await.unwrap();
        sqlx::query("SELECT 1 FROM document_automations WHERE document_id = $1 FOR UPDATE")
            .bind(id.as_uuid())
            .execute(&mut *holder)
            .await
            .unwrap();
        let back = due + chrono::Duration::hours(5);
        assert!(
            repository
                .claim_due_automations(back, 64)
                .await
                .unwrap()
                .is_empty()
        );
        holder.rollback().await.unwrap();

        // Two claims at once: one of them has it.
        let restarted = database.restarted().await;
        let (first, second) = tokio::join!(
            repository.claim_due_automations(back, 64),
            restarted.claim_due_automations(back, 64)
        );
        let mut claimed = first.unwrap();
        claimed.extend(second.unwrap());
        assert_eq!(claimed.len(), 1, "{claimed:?}");
        assert_eq!(claimed[0].document_id, id);
        assert_eq!(claimed[0].automation_id, "stamp");
        assert_eq!(claimed[0].author_id, bob);
        assert_eq!(claimed[0].name, "Stamp");
        // Missed hours run once: the next run is one interval on.
        assert!(
            repository
                .claim_due_automations(back, 64)
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            projected(&database.pool, id).await[0].3,
            back + chrono::Duration::minutes(30)
        );

        // The run stores Bob's update, and its result is listed.
        let run = repository
            .run_scheduled_automation(id, "stamp", bob, back)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(run.outcome.stored().unwrap().actor_id, bob);
        let result = json!({ "automation": "stamp", "result": "ran" });
        repository
            .record_automation_run(id, "stamp", back, &result)
            .await
            .unwrap();
        let listed = restarted.list_document_automations(id).await.unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].automation, "stamp");
        assert_eq!(listed[0].every_minutes, Some(30));
        assert_eq!(listed[0].last_run_at, Some(back));
        assert_eq!(listed[0].last_result, Some(result));
        assert_eq!(
            database.loaded_properties(id).await["Stamp"]["value"],
            json!("done")
        );

        // A copy and a batch document schedule what their state does.
        let copy = DocumentId::new();
        repository
            .clone_document_with_id(id, copy, &json!({}))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(projected(&database.pool, copy).await[0].1, bob.as_uuid());
        let batched = DocumentId::new();
        repository
            .apply_document_batch(
                ann,
                &[DocumentBatchEntry {
                    id: batched,
                    source: None,
                    properties: json!({ "content_type": "page" }),
                    update: Some(automation_of(
                        &CrdtDocument::new().encode_state(),
                        "nightly",
                        Some(&stamp(1440)),
                    )),
                    relations: Vec::new(),
                    uploaded_blob: None,
                }],
            )
            .await
            .unwrap();
        let nightly = projected(&database.pool, batched).await;
        assert_eq!(
            (nightly[0].0.as_str(), nightly[0].1, nightly[0].2),
            ("nightly", ann.as_uuid(), 1440)
        );

        // In trash, nothing of the document is claimed.
        assert!(repository.delete_document(batched, ann).await.unwrap());
        let later = back + chrono::Duration::days(3);
        let mut claimed: Vec<DocumentId> = repository
            .claim_due_automations(later, 64)
            .await
            .unwrap()
            .into_iter()
            .map(|due| due.document_id)
            .collect();
        claimed.sort();
        let mut expected = vec![id, copy];
        expected.sort();
        assert_eq!(claimed, expected);

        // Removed, it is no longer stored.
        repository
            .append_update(
                id,
                bob,
                &automation_of(&database.state(id).await, "stamp", None),
            )
            .await
            .unwrap()
            .unwrap();
        assert!(projected(&database.pool, id).await.is_empty());
        assert!(
            restarted
                .list_document_automations(id)
                .await
                .unwrap()
                .is_empty()
        );
    })
    .await;
}

// FR-AUTO-277, FR-AUTO-280: plugin-triggered automations project
// `plugin_triggers` and parameterized `plugin_trigger_subscriptions` into
// `document_automations` (with NULL next_run_at/schedule_error), survive
// cloning, and are found via the GIN-indexed lookup while excluding trashed docs.
#[tokio::test]
async fn plugin_triggered_automations_project_clone_and_query_on_postgres() {
    struct ResetCatalog;
    impl Drop for ResetCatalog {
        fn drop(&mut self) {
            planrs_automation::plugins::set_catalog(
                planrs_automation::plugins::PluginCatalog::default(),
            );
        }
    }

    with_database(|database| async move {
        let hc_id = uuid::Uuid::now_v7();
        let hc_id_str = hc_id.to_string();
        let catalog: planrs_automation::plugins::PluginCatalog = serde_json::from_value(json!({
            "plugins": [{
                "id": hc_id_str,
                "name": "Healthcheck Monitor",
                "functions": [],
                "triggers": [{
                    "name": "health_changed",
                    "wit_name": "health-changed",
                    "params": [{ "name": "target", "type": { "type": "url" } }],
                    "payload": {
                        "type": "record",
                        "fields": {
                            "target": { "type": "url" },
                            "healthy": { "type": "boolean" }
                        }
                    }
                }]
            }]
        }))
        .unwrap();
        let _reset = ResetCatalog;
        planrs_automation::plugins::set_catalog(catalog.clone());

        let repository = &database.repository;
        let ann = UserId::new();
        let doc = repository
            .create_document(&json!({ "content_type": "page" }))
            .await
            .unwrap();
        let page = doc.id.to_string();
        let mut crdt = CrdtDocument::new();
        crdt.declare_page(&page).unwrap();
        let status_id = crdt
            .create_property(
                &page,
                "Status",
                &json!({ "type": "string", "value": "Healthy" }),
                0,
            )
            .unwrap();
        let definition = json!({
            "name": "Health Monitor",
            "enabled": true,
            "rules": [{
                "on": format!("<expression v=\"1\"><plugin id=\"{hc_id}\"/>.health_changed(\"https://example.com\")</expression>"),
                "if": ["<expression v=\"1\">trigger.healthy == false</expression>"],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": page, "property": status_id } },
                    "value": "<expression v=\"1\">\"Degraded\"</expression>"
                }]
            }]
        });
        crdt.set_automation_with("hc", &definition, &catalog).unwrap();
        repository
            .append_update(doc.id, ann, &crdt.encode_state())
            .await
            .unwrap()
            .unwrap();

        let expected_inputs = r#"{"target":"https://example.com"}"#;
        let listed = repository.list_document_automations(doc.id).await.unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(
            listed[0].plugin_triggers,
            vec![format!("{hc_id}.health_changed")]
        );
        assert_eq!(listed[0].next_run_at, None);
        assert_eq!(listed[0].schedule_error, None);

        // Clone copies plugin_triggers and plugin_trigger_subscriptions too.
        let copy = repository
            .clone_document(doc.id, &json!({}))
            .await
            .unwrap()
            .unwrap();
        let matches = repository
            .list_plugin_triggered_automations(&hc_id_str, "health_changed", expected_inputs, 64)
            .await
            .unwrap();
        assert_eq!(matches.len(), 2);
        let subs = repository
            .list_plugin_trigger_subscriptions(&hc_id_str)
            .await
            .unwrap();
        assert_eq!(
            subs,
            vec![planrs_plugins::TriggerSubscription {
                trigger: "health_changed".to_owned(),
                inputs_json: expected_inputs.to_owned(),
            }]
        );

        // Trashing the original excludes it from trigger dispatch lookup.
        repository.delete_document(doc.id, ann).await.unwrap();
        let live_matches = repository
            .list_plugin_triggered_automations(&hc_id_str, "health_changed", expected_inputs, 64)
            .await
            .unwrap();
        assert_eq!(live_matches.len(), 1);
        assert_eq!(live_matches[0].document_id, copy.id);
    })
    .await;
}

// FR-AUTO-285, FR-AUTO-287, NFR-AUTO-004: server execution traces persist in
// `map:automation-traces` without re-projecting `document_automations` (keeping
// author_id, next_run_at, and anchor_at) or populating `document_mentions`;
// cloning via `clone_document_with_id` or `apply_document_batch` strips traces;
// removing an automation clears its traces and blocks orphan server writes.
#[tokio::test]
async fn automation_traces_preserve_projections_and_strip_on_clone() {
    use planrs::ports::repository::UpdateOutcome;
    use planrs_automation::{
        AutomationTrace, TRACE_SCHEMA_VERSION, TraceOrigin, TraceStatus, TraceStep, TraceStepKind,
        TraceStepStatus, TraceTriggerKind,
    };

    with_database(|database| async move {
        let (ann, bob) = (UserId::new(), UserId::new());
        let id = database.seed(ann, json!({ "content_type": "page" })).await;
        let repository = &database.repository;

        repository
            .append_update(
                id,
                ann,
                &automation_of(&database.state(id).await, "stamp", Some(&stamp(30))),
            )
            .await
            .unwrap()
            .unwrap();
        let before_rows = projected(&database.pool, id).await;
        let before_listed = repository.list_document_automations(id).await.unwrap();
        assert_eq!(before_rows.len(), 1);
        assert_eq!(before_rows[0].1, ann.as_uuid());
        let before_anchor = before_listed[0].anchor_at;

        // 1. First scheduled run writes `Stamp` and records a Server Ran trace.
        let due = before_rows[0].3;
        let first_run = repository
            .run_scheduled_automation(id, "stamp", ann, due)
            .await
            .unwrap()
            .unwrap();
        assert!(first_run.outcome.stored().is_some());
        assert_eq!(projected(&database.pool, id).await, before_rows);
        assert_eq!(
            repository.list_document_automations(id).await.unwrap()[0].anchor_at,
            before_anchor
        );

        // 2. Second scheduled run is a no-op on properties yet still persists a trace.
        let second_run = repository
            .run_scheduled_automation(id, "stamp", ann, due + chrono::Duration::seconds(1))
            .await
            .unwrap()
            .unwrap();
        assert!(second_run.outcome.stored().is_some());
        assert_eq!(projected(&database.pool, id).await, before_rows);

        // 3. Explicit `record_automation_trace` (even under another actor and with a
        //    `$user` payload) never alters `document_automations` or `document_mentions`.
        let failure_trace = AutomationTrace {
            v: TRACE_SCHEMA_VERSION,
            run_id: String::new(),
            automation_id: "stamp".to_owned(),
            origin: TraceOrigin::Server,
            trigger_kind: TraceTriggerKind::Schedule,
            status: TraceStatus::Failed,
            started_at: (due + chrono::Duration::seconds(2)).timestamp_millis(),
            duration_us: 250,
            error: Some("out-of-CRDT failure".to_owned()),
            truncated: false,
            steps: vec![TraceStep {
                index: 0,
                node_id: None,
                kind: TraceStepKind::Call,
                label: "Weather.current".to_owned(),
                status: TraceStepStatus::Error,
                branch: None,
                started_offset_us: 0,
                duration_us: 250,
                input: Some(json!({ "member": { "$user": bob.to_string() } })),
                output: None,
                error: Some("out-of-CRDT failure".to_owned()),
            }],
        };
        let trace_outcome = repository
            .record_automation_trace(id, bob, "stamp", &failure_trace)
            .await
            .unwrap()
            .unwrap();
        assert!(trace_outcome.stored().is_some());
        assert_eq!(
            projected(&database.pool, id).await,
            before_rows,
            "NFR-AUTO-004: trace write must not alter author_id or next_run_at"
        );
        assert_eq!(
            repository.list_document_automations(id).await.unwrap()[0].anchor_at,
            before_anchor,
            "NFR-AUTO-004: trace write must not alter anchor_at"
        );
        assert!(
            tagging(repository, bob).await.is_empty(),
            "NFR-AUTO-004: trace step payloads must not populate document_mentions"
        );
        assert!(
            commented_by(repository, bob).await.is_empty(),
            "NFR-AUTO-004: trace step payloads must not populate document_comments"
        );

        let loaded = repository.load_document(id).await.unwrap().unwrap();
        let summary = loaded.document().automation_trace_summary("stamp");
        assert_eq!(summary.traces.len(), 3);
        assert!(summary.last_run_errored);
        assert_eq!(summary.traces[0].status, TraceStatus::Failed);

        // 4. `clone_document_with_id` starts with an empty trace ledger (FR-AUTO-285).
        let copy = DocumentId::new();
        repository
            .clone_document_with_id(id, copy, &json!({}))
            .await
            .unwrap()
            .unwrap();
        let copy_doc = repository
            .load_document(copy)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        assert!(copy_doc.automation_traces().is_empty());
        assert_eq!(copy_doc.automations().len(), 1);

        // 5. Batch cloning (`apply_document_batch` with `source: Some(id)`) strips traces too.
        let batch_copy = DocumentId::new();
        repository
            .apply_document_batch(
                ann,
                &[DocumentBatchEntry {
                    id: batch_copy,
                    source: Some(id),
                    properties: json!({}),
                    update: None,
                    relations: Vec::new(),
                    uploaded_blob: None,
                }],
            )
            .await
            .unwrap();
        let batch_copy_doc = repository
            .load_document(batch_copy)
            .await
            .unwrap()
            .unwrap()
            .into_document();
        assert!(batch_copy_doc.automation_traces().is_empty());
        assert_eq!(batch_copy_doc.automations().len(), 1);

        // 6. Removing the automation clears traces and blocks late orphan trace writes.
        repository
            .append_update(
                id,
                ann,
                &automation_of(&database.state(id).await, "stamp", None),
            )
            .await
            .unwrap()
            .unwrap();
        assert!(
            repository
                .load_document(id)
                .await
                .unwrap()
                .unwrap()
                .document()
                .automation_traces()
                .is_empty()
        );
        let orphan_outcome = repository
            .record_automation_trace(id, ann, "stamp", &failure_trace)
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(orphan_outcome, UpdateOutcome::Unchanged { .. }));
        assert!(
            repository
                .load_document(id)
                .await
                .unwrap()
                .unwrap()
                .document()
                .automation_traces()
                .is_empty()
        );
    })
    .await;
}

// FR-AUTO-306: PostgreSQL projection of `#Poll.deadline` into
// `document_automation_poll_deadlines`, atomic single-claim via
// `claim_due_poll_deadlines`, cross-page `deadlineRef` refresh on property
// update / trash / restore, and clone/batch persistence.
#[tokio::test]
async fn postgres_poll_deadline_projection_claim_and_cross_page_refresh() {
    const POLL: &str = "22222222-2222-4222-8222-222222222299";
    with_database(|database| async move {
        let ann = UserId::new();
        let source_id = database.seed(ann, json!({ "content_type": "page" })).await;
        let source_page = source_id.to_string();
        let mut src_doc = CrdtDocument::restore(&database.state(source_id).await, &[]).unwrap();
        src_doc.declare_page(&source_page).unwrap();
        let src_before = src_doc.state_vector();
        let cutoff_prop_id = src_doc
            .create_property(
                &source_page,
                "cutoff",
                &json!({ "type": "date", "value": "2030-07-10" }),
                1,
            )
            .unwrap();
        database
            .repository
            .append_update(source_id, ann, &src_doc.encode_state_since(&src_before))
            .await
            .unwrap()
            .unwrap();
        let poll_doc_id = database.seed(ann, json!({ "content_type": "page" })).await;
        let page = poll_doc_id.to_string();

        let mut doc = CrdtDocument::restore(&database.state(poll_doc_id).await, &[]).unwrap();
        doc.declare_page(&page).unwrap();
        doc.set_page_id(&page);
        let before = doc.state_vector();
        let prop_id = doc
            .create_property(&page, "Log", &json!({ "type": "string", "value": "" }), 1)
            .unwrap();
        doc.add_block(
            &json!({
                "id": POLL,
                "type": "poll",
                "poll": {
                    "question": "Release?",
                    "deadlineRef": { "$ref": source_id.to_string(), "property": "cutoff" }
                }
            }),
            None,
            None,
        )
        .unwrap();
        let poll_chip = format!(r#"<value block="{POLL}" doc="{page}"/>"#);
        doc.set_automation(
            "dl_pg",
            &json!({
                "name": "PG Deadline",
                "enabled": true,
                "rules": [{
                    "on": format!(r#"<expression v="1">{poll_chip}.deadline</expression>"#),
                    "then": [{
                        "kind": "set",
                        "target": { "value": { "doc": page, "property": prop_id } },
                        "value": r#"<expression v="1">trigger.deadline</expression>"#
                    }]
                }]
            }),
        )
        .unwrap();
        let update = doc.encode_state_since(&before);
        database
            .repository
            .append_update(poll_doc_id, ann, &update)
            .await
            .unwrap()
            .unwrap();

        // Projected into `document_automation_poll_deadlines` with 2030-07-11T00:00:00Z.
        let list = database
            .repository
            .list_document_automations(poll_doc_id)
            .await
            .unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].poll_deadlines.len(), 1);
        assert_eq!(
            list[0].poll_deadlines[0].deadline_at.to_rfc3339(),
            "2030-07-11T00:00:00+00:00"
        );
        assert_eq!(
            list[0].poll_deadlines[0].source_document_id,
            Some(source_id)
        );

        // Updating source property updates projected deadline.
        database
            .repository
            .update_document_properties(
                source_id,
                &json!({ "cutoff": { "type": "date", "value": "2030-07-15" } }),
            )
            .await
            .unwrap();
        let list2 = database
            .repository
            .list_document_automations(poll_doc_id)
            .await
            .unwrap();
        assert_eq!(
            list2[0].poll_deadlines[0].deadline_at.to_rfc3339(),
            "2030-07-16T00:00:00+00:00"
        );

        // Trashing source clears projection; restoring re-arms it.
        database
            .repository
            .delete_document_returning_ids(source_id, ann)
            .await
            .unwrap();
        assert!(
            database
                .repository
                .list_document_automations(poll_doc_id)
                .await
                .unwrap()[0]
                .poll_deadlines
                .is_empty()
        );
        database
            .repository
            .restore_document_returning_ids(source_id)
            .await
            .unwrap();
        assert_eq!(
            database
                .repository
                .list_document_automations(poll_doc_id)
                .await
                .unwrap()[0]
                .poll_deadlines
                .len(),
            1
        );

        // Clone preserves poll deadline projection.
        let clone_id = DocumentId::new();
        database
            .repository
            .clone_document_with_id(poll_doc_id, clone_id, &json!({}))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            database
                .repository
                .list_document_automations(clone_id)
                .await
                .unwrap()[0]
                .poll_deadlines
                .len(),
            1
        );

        // Claiming at due time returns each once and marks `fired_deadline_at`.
        let due_at = chrono::DateTime::parse_from_rfc3339("2030-07-16T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let claimed = database
            .repository
            .claim_due_poll_deadlines(due_at, 10)
            .await
            .unwrap();
        assert_eq!(claimed.len(), 2);
        let second = database
            .repository
            .claim_due_poll_deadlines(due_at, 10)
            .await
            .unwrap();
        assert!(
            second.is_empty(),
            "claimed poll deadlines must not double-fire"
        );

        // Moving an already-fired deadline to another past date must NOT re-claim.
        database
            .repository
            .update_document_properties(
                source_id,
                &json!({ "cutoff": { "type": "date", "value": "2020-01-01" } }),
            )
            .await
            .unwrap();
        assert!(
            database
                .repository
                .claim_due_poll_deadlines(Utc::now(), 10)
                .await
                .unwrap()
                .is_empty(),
            "moving an already-fired deadline to another past date must not re-fire"
        );

        // Extending to a future date re-arms; shortening an armed unfired deadline to <= now fires once.
        database
            .repository
            .update_document_properties(
                source_id,
                &json!({ "cutoff": { "type": "date", "value": "2031-05-01" } }),
            )
            .await
            .unwrap();
        database
            .repository
            .update_document_properties(
                source_id,
                &json!({ "cutoff": { "type": "date", "value": "2020-02-01" } }),
            )
            .await
            .unwrap();
        let shortened = database
            .repository
            .claim_due_poll_deadlines(Utc::now(), 10)
            .await
            .unwrap();
        assert_eq!(
            shortened.len(),
            2,
            "shortening an armed unfired cross-page deadline to <= now must claim both poll docs"
        );

        // Batch creation of a pre-referenced source document propagates to existing poll deadlines.
        let batch_poll = "22222222-2222-4222-8222-222222222299";
        let batch_src_id = DocumentId::new();
        let poll_doc_2 = database.seed(ann, json!({ "content_type": "page" })).await;
        let page2 = poll_doc_2.to_string();
        let state2 = database.state(poll_doc_2).await;
        let mut doc2 = CrdtDocument::restore(&state2, &[]).unwrap();
        doc2.declare_page(&page2).unwrap();
        let before2 = doc2.state_vector();
        let prop2 = doc2
            .create_property(&page2, "Out", &json!({ "type": "string", "value": "" }), 1)
            .unwrap();
        doc2.add_block(
            &json!({
                "id": batch_poll,
                "type": "poll",
                "poll": {
                    "question": "Batch source?",
                    "deadlineRef": { "$ref": batch_src_id.to_string(), "property": "launch" }
                }
            }),
            None,
            None,
        )
        .unwrap();
        let chip2 = format!(r#"<value block="{batch_poll}" doc="{page2}"/>"#);
        doc2.set_automation(
            "dl_batch",
            &json!({
                "name": "Batch Source Deadline",
                "enabled": true,
                "rules": [{
                    "on": format!(r#"<expression v="1">{chip2}.deadline</expression>"#),
                    "then": [{
                        "kind": "set",
                        "target": { "value": { "doc": page2, "property": prop2 } },
                        "value": r#"<expression v="1">trigger.deadline</expression>"#
                    }]
                }]
            }),
        )
        .unwrap();
        database
            .repository
            .append_update(poll_doc_2, ann, &doc2.encode_state_since(&before2))
            .await
            .unwrap()
            .unwrap();
        assert!(
            database
                .repository
                .list_document_automations(poll_doc_2)
                .await
                .unwrap()[0]
                .poll_deadlines
                .is_empty()
        );
        database
            .repository
            .apply_document_batch(
                ann,
                &[DocumentBatchEntry {
                    id: batch_src_id,
                    source: None,
                    properties: json!({
                        "content_type": "page",
                        "launch": { "type": "date", "value": "2033-04-10" }
                    }),
                    update: None,
                    relations: Vec::new(),
                    uploaded_blob: None,
                }],
            )
            .await
            .unwrap();
        let after_batch = database
            .repository
            .list_document_automations(poll_doc_2)
            .await
            .unwrap();
        assert_eq!(after_batch[0].poll_deadlines.len(), 1);
        assert_eq!(
            after_batch[0].poll_deadlines[0].deadline_at.to_rfc3339(),
            "2033-04-11T00:00:00+00:00"
        );

        // CRDT `append_update` property rename/removal on referenced source document
        // propagates immediately into `document_automation_poll_deadlines` (`FR-AUTO-306`).
        let mut src_doc_2 = CrdtDocument::restore(&database.state(source_id).await, &[]).unwrap();
        let src_sv_2 = src_doc_2.state_vector();
        src_doc_2
            .set_property_value(
                &cutoff_prop_id,
                &json!({ "type": "date", "value": "2034-01-10" }),
            )
            .unwrap();
        database
            .repository
            .append_update(source_id, ann, &src_doc_2.encode_state_since(&src_sv_2))
            .await
            .unwrap()
            .unwrap();
        let after_crdt_edit = database
            .repository
            .list_document_automations(poll_doc_id)
            .await
            .unwrap();
        assert_eq!(
            after_crdt_edit[0].poll_deadlines[0]
                .deadline_at
                .to_rfc3339(),
            "2034-01-11T00:00:00+00:00"
        );
        let src_sv_3 = src_doc_2.state_vector();
        src_doc_2.remove_property_by_id(&cutoff_prop_id).unwrap();
        database
            .repository
            .append_update(source_id, ann, &src_doc_2.encode_state_since(&src_sv_3))
            .await
            .unwrap()
            .unwrap();
        assert!(
            database
                .repository
                .list_document_automations(poll_doc_id)
                .await
                .unwrap()[0]
                .poll_deadlines
                .is_empty()
        );

        // Trashing and restoring a poll's own document suppresses retroactive firing of
        // past unfired static deadlines (`FR-AUTO-066`, `FR-AUTO-306`).
        let static_doc_id = database.seed(ann, json!({ "content_type": "page" })).await;
        let static_page = static_doc_id.to_string();
        let static_poll = "22222222-2222-4222-8222-222222222297";
        let mut sdoc = CrdtDocument::restore(&database.state(static_doc_id).await, &[]).unwrap();
        sdoc.declare_page(&static_page).unwrap();
        sdoc.set_page_id(&static_page);
        let s_sv1 = sdoc.state_vector();
        let s_prop = sdoc
            .create_property(
                &static_page,
                "Out",
                &json!({ "type": "string", "value": "" }),
                1,
            )
            .unwrap();
        sdoc.add_block(
            &json!({
                "id": static_poll,
                "type": "poll",
                "poll": { "question": "Own trash?", "deadline": "2034-05-01T00:00:00Z" }
            }),
            None,
            None,
        )
        .unwrap();
        let schip = format!(r#"<value block="{static_poll}" doc="{static_page}"/>"#);
        sdoc.set_automation(
            "dl_static_restore",
            &json!({
                "name": "Static Restore",
                "enabled": true,
                "rules": [{
                    "on": format!(r#"<expression v="1">{schip}.deadline</expression>"#),
                    "then": [{
                        "kind": "set",
                        "target": { "value": { "doc": static_page, "property": s_prop } },
                        "value": r#"<expression v="1">trigger.deadline</expression>"#
                    }]
                }]
            }),
        )
        .unwrap();
        database
            .repository
            .append_update(static_doc_id, ann, &sdoc.encode_state_since(&s_sv1))
            .await
            .unwrap()
            .unwrap();
        // Shorten armed deadline to past without ticking, then trash + restore the poll's own document:
        let s_sv2 = sdoc.state_vector();
        sdoc.patch_block(
            static_poll,
            &json!({ "poll": { "deadline": "2020-03-01T00:00:00Z" } }),
        )
        .unwrap();
        database
            .repository
            .append_update(static_doc_id, ann, &sdoc.encode_state_since(&s_sv2))
            .await
            .unwrap()
            .unwrap();
        database
            .repository
            .delete_document_returning_ids(static_doc_id, ann)
            .await
            .unwrap();
        database
            .repository
            .restore_document_returning_ids(static_doc_id)
            .await
            .unwrap();
        let claimed_after_restore = database
            .repository
            .claim_due_poll_deadlines(Utc::now(), 10)
            .await
            .unwrap();
        assert!(
            claimed_after_restore
                .iter()
                .all(|c| c.due.document_id != static_doc_id),
            "restored document's past deadline must not fire retroactively"
        );
    })
    .await;
}
