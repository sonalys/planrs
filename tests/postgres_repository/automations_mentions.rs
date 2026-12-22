use chrono::Utc;
use planrs::{
    adapters::postgres::PostgresRepository,
    crdt::CrdtDocument,
    ports::repository::{
        DocumentBatchEntry, DocumentBatchWriter, DocumentId, DocumentRepository, UserId,
    },
};
use serde_json::{Value, json};
use sqlx::{PgPool, Row as _};

use super::harness::{edit_as, edit_of, with_database};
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
        database
            .repository
            .append_update(id, author, &tag(database.state(id).await, bob, true))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(tagging(&database.repository, ann).await, tagged_ann);
        assert_eq!(tagging(&database.repository, bob).await.len(), 1);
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
        let batched_bob = DocumentId::new();
        let batched = DocumentId::new();
        database
            .repository
            .apply_document_batch(
                author,
                &[
                    DocumentBatchEntry {
                        id: batched_bob,
                        properties: json!({ "content_type": "page" }),
                        update: Some(mention_as(
                            60,
                            &CrdtDocument::new().encode_state(),
                            bob,
                            true,
                        )),
                        relations: Vec::new(),
                        uploaded_blob: None,
                    },
                    DocumentBatchEntry {
                        id: batched,
                        properties: json!({ "content_type": "page" }),
                        update: Some(mention_as(
                            61,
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
        let mut tagging_bob = tagging(&restarted, bob)
            .await
            .into_iter()
            .map(|(id, _)| id)
            .collect::<Vec<_>>();
        tagging_bob.sort();
        let mut expected = vec![id, batched_bob];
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
        assert!(
            restarted
                .delete_document(batched_bob, author)
                .await
                .unwrap()
        );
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
        database
            .repository
            .append_update(id, author, &mark(database.state(id).await, bob, true))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(commented_by(&database.repository, ann).await, ann_first);
        assert_eq!(commented_by(&database.repository, bob).await.len(), 1);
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
        let second_bob = DocumentId::new();
        let third_bob = DocumentId::new();
        let batched = DocumentId::new();
        database
            .repository
            .apply_document_batch(
                author,
                &[
                    DocumentBatchEntry {
                        id: second_bob,
                        properties: json!({ "content_type": "page" }),
                        update: Some(commenter_as(
                            79,
                            &CrdtDocument::new().encode_state(),
                            bob,
                            true,
                        )),
                        relations: Vec::new(),
                        uploaded_blob: None,
                    },
                    DocumentBatchEntry {
                        id: third_bob,
                        properties: json!({ "content_type": "page" }),
                        update: Some(commenter_as(
                            80,
                            &CrdtDocument::new().encode_state(),
                            bob,
                            true,
                        )),
                        relations: Vec::new(),
                        uploaded_blob: None,
                    },
                    DocumentBatchEntry {
                        id: batched,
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
        let mut expected = vec![id, second_bob, third_bob];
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
        assert!(restarted.delete_document(second_bob, author).await.unwrap());
        let mut bob_after_trash = commented_by(&restarted, bob)
            .await
            .into_iter()
            .map(|(doc_id, _)| doc_id)
            .collect::<Vec<_>>();
        bob_after_trash.sort();
        let mut expected_after_trash = vec![id, third_bob];
        expected_after_trash.sort();
        assert_eq!(bob_after_trash, expected_after_trash);

        assert!(
            restarted
                .restore_document(second_bob)
                .await
                .unwrap()
                .is_some()
        );
        let mut bob_after_restore = commented_by(&restarted, bob)
            .await
            .into_iter()
            .map(|(doc_id, _)| doc_id)
            .collect::<Vec<_>>();
        bob_after_restore.sort();
        assert_eq!(bob_after_restore, expected);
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
fn stamp(every_minutes: u32) -> Value {
    json!({
        "name": "Stamp",
        "context": { "stamp": { "kind": "property", "name": "Stamp" } },
        "when": [{ "kind": "schedule", "every_minutes": every_minutes }],
        "then": [{ "kind": "set", "handle": "stamp", "value": "\"done\"" }]
    })
}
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
        sqlx::query(
            "UPDATE active_automation_schedules SET next_run_at = NULL, schedule_error = 'unknown zone' \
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
fn automation_of(state: &[u8], id: &str, definition: Option<&Value>) -> Vec<u8> {
    let mut document = CrdtDocument::restore(state, &[]).unwrap();
    let before = document.state_vector();
    match definition {
        Some(definition) => document.set_automation(id, definition).unwrap(),
        None => assert!(document.remove_automation(id)),
    }
    document.encode_state_since(&before)
}
async fn projected(
    pool: &PgPool,
    id: DocumentId,
) -> Vec<(String, uuid::Uuid, i32, chrono::DateTime<Utc>)> {
    sqlx::query_as(
        "SELECT a.automation_id, a.author_id, a.every_minutes, s.next_run_at \
         FROM document_automations a \
         JOIN active_automation_schedules s \
           ON s.document_id = a.document_id \
          AND s.automation_id = a.automation_id \
         WHERE a.document_id = $1 ORDER BY a.automation_id",
    )
    .bind(id.as_uuid())
    .fetch_all(pool)
    .await
    .unwrap()
}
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
        assert!(
            repository
                .claim_due_automations(due - chrono::Duration::seconds(1), 64)
                .await
                .unwrap()
                .is_empty()
        );
        let mut holder = database.pool.begin().await.unwrap();
        sqlx::query("SELECT 1 FROM active_automation_schedules WHERE document_id = $1 FOR UPDATE")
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
        let batched = DocumentId::new();
        repository
            .apply_document_batch(
                ann,
                &[DocumentBatchEntry {
                    id: batched,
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
        assert!(repository.delete_document(batched, ann).await.unwrap());
        let later = back + chrono::Duration::days(3);
        let claimed: Vec<DocumentId> = repository
            .claim_due_automations(later, 64)
            .await
            .unwrap()
            .into_iter()
            .map(|due| due.document_id)
            .collect();
        assert_eq!(claimed, vec![id]);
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
#[tokio::test]
async fn plugin_triggered_automations_project_and_query_on_postgres() {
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
        let second = repository
            .create_document(&json!({ "content_type": "page" }))
            .await
            .unwrap();
        let second_page = second.id.to_string();
        let mut second_crdt = CrdtDocument::new();
        second_crdt.declare_page(&second_page).unwrap();
        let second_status_id = second_crdt
            .create_property(
                &second_page,
                "Status",
                &json!({ "type": "string", "value": "Healthy" }),
                0,
            )
            .unwrap();
        let second_definition = json!({
            "name": "Health Monitor",
            "enabled": true,
            "rules": [{
                "on": format!("<expression v=\"1\"><plugin id=\"{hc_id}\"/>.health_changed(\"https://example.com\")</expression>"),
                "if": ["<expression v=\"1\">trigger.healthy == false</expression>"],
                "then": [{
                    "kind": "set",
                    "target": { "value": { "doc": second_page, "property": second_status_id } },
                    "value": "<expression v=\"1\">\"Degraded\"</expression>"
                }]
            }]
        });
        second_crdt
            .set_automation_with("hc", &second_definition, &catalog)
            .unwrap();
        repository
            .append_update(second.id, ann, &second_crdt.encode_state())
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
        repository.delete_document(doc.id, ann).await.unwrap();
        let live_matches = repository
            .list_plugin_triggered_automations(&hc_id_str, "health_changed", expected_inputs, 64)
            .await
            .unwrap();
        assert_eq!(live_matches.len(), 1);
        assert_eq!(live_matches[0].document_id, second.id);
    })
    .await;
}
#[tokio::test]
async fn automation_traces_preserve_projections() {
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
        let second_run = repository
            .run_scheduled_automation(id, "stamp", ann, due + chrono::Duration::seconds(1))
            .await
            .unwrap()
            .unwrap();
        assert!(second_run.outcome.stored().is_some());
        assert_eq!(projected(&database.pool, id).await, before_rows);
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
        let list = database
            .repository
            .list_document_automations(poll_doc_id)
            .await
            .unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].scheduled_triggers.len(), 1);
        assert_eq!(
            list[0].scheduled_triggers[0].fire_at.to_rfc3339(),
            "2030-07-11T00:00:00+00:00"
        );
        assert_eq!(
            list[0].scheduled_triggers[0].source_document_ids,
            vec![source_id]
        );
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
            list2[0].scheduled_triggers[0].fire_at.to_rfc3339(),
            "2030-07-16T00:00:00+00:00"
        );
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
                .scheduled_triggers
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
                .scheduled_triggers
                .len(),
            1
        );
        let due_at = chrono::DateTime::parse_from_rfc3339("2030-07-16T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let claimed = database
            .repository
            .claim_due_triggers(due_at, 10)
            .await
            .unwrap();
        assert_eq!(claimed.len(), 1);
        let second = database
            .repository
            .claim_due_triggers(due_at, 10)
            .await
            .unwrap();
        assert!(
            second.is_empty(),
            "claimed poll deadlines must not double-fire"
        );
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
                .claim_due_triggers(Utc::now(), 10)
                .await
                .unwrap()
                .is_empty(),
            "moving an already-fired deadline to another past date must not re-fire"
        );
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
            .claim_due_triggers(Utc::now(), 10)
            .await
            .unwrap();
        assert_eq!(
            shortened.len(),
            1,
            "shortening an armed unfired cross-page deadline to <= now must claim the poll doc"
        );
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
                .scheduled_triggers
                .is_empty()
        );
        database
            .repository
            .apply_document_batch(
                ann,
                &[DocumentBatchEntry {
                    id: batch_src_id,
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
        assert_eq!(after_batch[0].scheduled_triggers.len(), 1);
        assert_eq!(
            after_batch[0].scheduled_triggers[0].fire_at.to_rfc3339(),
            "2033-04-11T00:00:00+00:00"
        );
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
            after_crdt_edit[0].scheduled_triggers[0]
                .fire_at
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
                .scheduled_triggers
                .is_empty()
        );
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
            .claim_due_triggers(Utc::now(), 10)
            .await
            .unwrap();
        assert!(
            claimed_after_restore
                .iter()
                .all(|c| c.document_id != static_doc_id),
            "restored document's past deadline must not fire retroactively"
        );
        let s_sv3 = sdoc.state_vector();
        sdoc.remove_block(static_poll).unwrap();
        database
            .repository
            .append_update(static_doc_id, ann, &sdoc.encode_state_since(&s_sv3))
            .await
            .unwrap()
            .unwrap();
        assert!(
            database
                .repository
                .list_document_automations(static_doc_id)
                .await
                .unwrap()[0]
                .scheduled_triggers
                .is_empty(),
            "deleting a trigger-owning block must cascade-delete its triggers"
        );
    })
    .await;
}

#[tokio::test]
async fn postgres_null_occurrence_trigger_fires_once_and_does_not_loop() {
    with_database(|database| async move {
        let ann = UserId::new();
        let doc_id = database.seed(ann, json!({ "content_type": "page" })).await;
        let past = Utc::now() - chrono::Duration::minutes(5);
        sqlx::query(
            "INSERT INTO document_trigger_owners \
                 (document_id, owner_kind, owner_id, owner_type) \
             VALUES ($1, 'block', 'null-occ-owner', 'poll')",
        )
        .bind(doc_id.as_uuid())
        .execute(&database.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO document_triggers \
                 (document_id, owner_kind, owner_id, trigger_kind, slot_key, \
                  recurrence_kind, missed_policy, locality, fire_at, occurrence_key, spec_hash) \
             VALUES ($1, 'block', 'null-occ-owner', 'poll.deadline', '', \
                     'one_shot', 'suppress_past_on_learn', 'server_only', $2, NULL, 'hash-null-occ')",
        )
        .bind(doc_id.as_uuid())
        .bind(past)
        .execute(&database.pool)
        .await
        .unwrap();

        let first = database
            .repository
            .claim_due_triggers(Utc::now(), 10)
            .await
            .unwrap();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].owner_id, "null-occ-owner");

        let second = database
            .repository
            .claim_due_triggers(Utc::now(), 10)
            .await
            .unwrap();
        assert!(second.is_empty());

        let row = sqlx::query(
            "SELECT fire_at, last_fired_at FROM document_triggers \
             WHERE document_id = $1 AND owner_id = 'null-occ-owner'",
        )
        .bind(doc_id.as_uuid())
        .fetch_one(&database.pool)
        .await
        .unwrap();
        let fire_at: Option<chrono::DateTime<Utc>> = row.try_get("fire_at").unwrap();
        let last_fired_at: Option<chrono::DateTime<Utc>> = row.try_get("last_fired_at").unwrap();
        assert!(fire_at.is_none());
        assert!(last_fired_at.is_some());
    })
    .await;
}

#[tokio::test]
async fn postgres_multi_dependency_refresh_preserves_full_spec_hash_and_deduplicates() {
    with_database(|database| async move {
        use planrs_automation::{
            ExecutionLocality, MissedFirePolicy, TriggerDependency, TriggerOwner, TriggerOwnerKind,
            TriggerRecurrence, compute_spec_hash,
        };

        let ann = UserId::new();
        let src_a = database
            .seed(
                ann,
                json!({ "content_type": "page", "cutoff": { "type": "date", "value": "2030-07-10" } }),
            )
            .await;
        let src_b = database
            .seed(
                ann,
                json!({ "content_type": "page", "cutoff": { "type": "date", "value": "2030-08-10" } }),
            )
            .await;
        let target_doc = database.seed(ann, json!({ "content_type": "page" })).await;
        sqlx::query(
            "INSERT INTO document_trigger_owners \
                 (document_id, owner_kind, owner_id, owner_type) \
             VALUES ($1, 'block', 'multi-dep-poll', 'poll')",
        )
        .bind(target_doc.as_uuid())
        .execute(&database.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO document_triggers \
                 (document_id, owner_kind, owner_id, trigger_kind, slot_key, \
                  recurrence_kind, missed_policy, locality, fire_at, occurrence_key, spec_hash) \
             VALUES ($1, 'block', 'multi-dep-poll', 'poll.deadline', '', \
                     'one_shot', 'suppress_past_on_learn', 'server_only', NULL, NULL, 'stale-hash')",
        )
        .bind(target_doc.as_uuid())
        .execute(&database.pool)
        .await
        .unwrap();
        for src in [src_a, src_b] {
            sqlx::query(
                "INSERT INTO document_trigger_dependencies \
                     (document_id, owner_kind, owner_id, trigger_kind, slot_key, \
                      source_document_id, source_property) \
                 VALUES ($1, 'block', 'multi-dep-poll', 'poll.deadline', '', $2, 'cutoff')",
            )
            .bind(target_doc.as_uuid())
            .bind(src.as_uuid())
            .execute(&database.pool)
            .await
            .unwrap();
        }

        database
            .repository
            .update_document_properties(
                src_a,
                &json!({ "cutoff": { "type": "date", "value": "2030-07-20" } }),
            )
            .await
            .unwrap();

        let row = sqlx::query(
            "SELECT fire_at, occurrence_key, spec_hash FROM document_triggers \
             WHERE document_id = $1 AND owner_id = 'multi-dep-poll'",
        )
        .bind(target_doc.as_uuid())
        .fetch_one(&database.pool)
        .await
        .unwrap();
        let fire_at: Option<chrono::DateTime<Utc>> = row.try_get("fire_at").unwrap();
        let occ: Option<String> = row.try_get("occurrence_key").unwrap();
        let spec_hash: String = row.try_get("spec_hash").unwrap();
        let mut expected_sources = vec![src_a, src_b];
        expected_sources.sort_by_key(DocumentId::as_uuid);
        let expected_deps: Vec<TriggerDependency> = expected_sources
            .into_iter()
            .map(|id| TriggerDependency::DocumentProperty {
                document_id: id.to_string(),
                property: "cutoff".to_owned(),
            })
            .collect();
        let expected_hash = compute_spec_hash(
            &TriggerOwner {
                kind: TriggerOwnerKind::Block,
                id: "multi-dep-poll".to_owned(),
                owner_type: "poll".to_owned(),
                parent_block_id: None,
            },
            "poll.deadline",
            "",
            &TriggerRecurrence::OneShot,
            MissedFirePolicy::SuppressPastOnLearn,
            ExecutionLocality::ServerOnly,
            fire_at.map(|ts| ts.timestamp_millis()),
            occ.as_deref(),
            &expected_deps,
            None,
            None,
        );
        assert_eq!(spec_hash, expected_hash);

        let batch_src_a = DocumentId::new();
        let batch_src_b = DocumentId::new();
        sqlx::query(
            "INSERT INTO document_trigger_owners \
                 (document_id, owner_kind, owner_id, owner_type) \
             VALUES ($1, 'block', 'batch-multi-dep', 'poll')",
        )
        .bind(target_doc.as_uuid())
        .execute(&database.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO document_triggers \
                 (document_id, owner_kind, owner_id, trigger_kind, slot_key, \
                  recurrence_kind, missed_policy, locality, fire_at, occurrence_key, spec_hash) \
             VALUES ($1, 'block', 'batch-multi-dep', 'poll.deadline', '', \
                     'one_shot', 'suppress_past_on_learn', 'server_only', NULL, NULL, 'stale-batch')",
        )
        .bind(target_doc.as_uuid())
        .execute(&database.pool)
        .await
        .unwrap();
        for src in [batch_src_a, batch_src_b] {
            sqlx::query(
                "INSERT INTO document_trigger_dependencies \
                     (document_id, owner_kind, owner_id, trigger_kind, slot_key, \
                      source_document_id, source_property) \
                 VALUES ($1, 'block', 'batch-multi-dep', 'poll.deadline', '', $2, 'cutoff')",
            )
            .bind(target_doc.as_uuid())
            .bind(src.as_uuid())
            .execute(&database.pool)
            .await
            .unwrap();
        }
        database
            .repository
            .apply_document_batch(
                ann,
                &[
                    DocumentBatchEntry {
                        id: batch_src_a,
                        properties: json!({
                            "content_type": "page",
                            "cutoff": { "type": "date", "value": "2030-09-01" }
                        }),
                        update: None,
                        relations: Vec::new(),
                        uploaded_blob: None,
                    },
                    DocumentBatchEntry {
                        id: batch_src_b,
                        properties: json!({
                            "content_type": "page",
                            "cutoff": { "type": "date", "value": "2030-10-01" }
                        }),
                        update: None,
                        relations: Vec::new(),
                        uploaded_blob: None,
                    },
                ],
            )
            .await
            .unwrap();
        let batch_row = sqlx::query(
            "SELECT fire_at FROM document_triggers \
             WHERE document_id = $1 AND owner_id = 'batch-multi-dep'",
        )
        .bind(target_doc.as_uuid())
        .fetch_one(&database.pool)
        .await
        .unwrap();
        let batch_fire_at: Option<chrono::DateTime<Utc>> = batch_row.try_get("fire_at").unwrap();
        assert!(batch_fire_at.is_some());
    })
    .await;
}

#[tokio::test]
async fn postgres_record_run_and_reschedule_guard_trashed_and_edited_automations() {
    with_database(|database| async move {
        let ann = UserId::new();
        let id = database.seed(ann, json!({ "content_type": "page" })).await;
        let def_v1 = stamp(30);
        let def_v2 = stamp(60);
        database
            .repository
            .append_update(
                id,
                ann,
                &automation_of(&database.state(id).await, "guarded", Some(&def_v1)),
            )
            .await
            .unwrap()
            .unwrap();
        let now = Utc::now();
        database
            .repository
            .record_automation_run_if_unchanged(
                id,
                "guarded",
                Some(&def_v2),
                now,
                &json!({ "result": "wrong_def" }),
            )
            .await
            .unwrap();
        assert!(
            database
                .repository
                .list_document_automations(id)
                .await
                .unwrap()[0]
                .last_result
                .is_none()
        );
        database
            .repository
            .record_automation_run_if_unchanged(
                id,
                "guarded",
                Some(&def_v1),
                now,
                &json!({ "result": "ok" }),
            )
            .await
            .unwrap();
        assert_eq!(
            database
                .repository
                .list_document_automations(id)
                .await
                .unwrap()[0]
                .last_result,
            Some(json!({ "result": "ok" }))
        );

        sqlx::query(
            "UPDATE active_automation_schedules SET next_run_at = NULL, schedule_error = 'legacy error' \
             WHERE document_id = $1 AND automation_id = 'guarded'",
        )
        .bind(id.as_uuid())
        .execute(&database.pool)
        .await
        .unwrap();
        database.repository.delete_document(id, ann).await.unwrap();
        let rescheduled = database
            .repository
            .reschedule_unreadable_automations(now + chrono::Duration::minutes(10))
            .await
            .unwrap();
        assert_eq!(rescheduled, 0);
        database
            .repository
            .record_automation_run_if_unchanged(
                id,
                "guarded",
                Some(&def_v1),
                now + chrono::Duration::minutes(5),
                &json!({ "result": "after_trash" }),
            )
            .await
            .unwrap();
        assert_eq!(
            database
                .repository
                .list_document_automations(id)
                .await
                .unwrap()[0]
                .last_result,
            Some(json!({ "result": "ok" }))
        );
    })
    .await;
}

#[tokio::test]
async fn postgres_list_recurring_task_triggers_keyset_pagination() {
    with_database(|database| async move {
        let ann = UserId::new();
        let doc_a = database.seed(ann, json!({ "content_type": "page" })).await;
        let doc_b = database.seed(ann, json!({ "content_type": "page" })).await;
        let (low_doc, high_doc) = if doc_a.as_uuid() < doc_b.as_uuid() {
            (doc_a, doc_b)
        } else {
            (doc_b, doc_a)
        };
        let t0 = Utc::now() - chrono::Duration::hours(2);
        let t1 = t0 + chrono::Duration::minutes(5);
        let seeds = [
            (low_doc, "task-a1", t0),
            (low_doc, "task-a2", t0),
            (low_doc, "task-a3", t0),
            (high_doc, "task-b1", t0),
            (high_doc, "task-b2", t0),
            (low_doc, "task-c1", t1),
        ];
        for (idx, (doc_id, owner_id, fire_at)) in seeds.iter().enumerate() {
            sqlx::query(
                "INSERT INTO document_trigger_owners \
                     (document_id, owner_kind, owner_id, owner_type) \
                 VALUES ($1, 'block', $2, 'recurring_task')",
            )
            .bind(doc_id.as_uuid())
            .bind(*owner_id)
            .execute(&database.pool)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO document_triggers \
                     (document_id, owner_kind, owner_id, trigger_kind, slot_key, \
                      recurrence_kind, missed_policy, locality, fire_at, occurrence_key, spec_hash) \
                 VALUES ($1, 'block', $2, 'recurring.task_due', '', \
                         'one_shot', 'suppress_past_on_learn', 'server_only', $3, $4, $5)",
            )
            .bind(doc_id.as_uuid())
            .bind(*owner_id)
            .bind(*fire_at)
            .bind(format!("count:1@{idx}"))
            .bind(format!("hash-{idx}"))
            .execute(&database.pool)
            .await
            .unwrap();
        }
        let mut collected = Vec::new();
        let mut cursor: Option<(chrono::DateTime<Utc>, DocumentId, String)> = None;
        loop {
            let after = cursor
                .as_ref()
                .map(|(at, did, tid)| (*at, *did, tid.as_str()));
            let page = database
                .repository
                .list_recurring_task_triggers(after, 2)
                .await
                .unwrap();
            if page.is_empty() {
                break;
            }
            cursor = page
                .last()
                .map(|entry| (entry.fire_at, entry.document.id, entry.task_id.clone()));
            collected.extend(
                page.into_iter()
                    .map(|entry| (entry.document.id, entry.task_id)),
            );
        }
        assert_eq!(
            collected,
            vec![
                (low_doc, "task-a1".to_owned()),
                (low_doc, "task-a2".to_owned()),
                (low_doc, "task-a3".to_owned()),
                (high_doc, "task-b1".to_owned()),
                (high_doc, "task-b2".to_owned()),
                (low_doc, "task-c1".to_owned()),
            ]
        );
    })
    .await;
}

#[tokio::test]
async fn postgres_concurrent_mutual_cross_page_trigger_updates_never_deadlock() {
    with_database(|database| async move {
        let ann = UserId::new();
        let doc_a = database
            .seed(
                ann,
                json!({
                    "content_type": "page",
                    "cutoff": { "type": "date", "value": "2030-01-10" }
                }),
            )
            .await;
        let doc_b = database
            .seed(
                ann,
                json!({
                    "content_type": "page",
                    "cutoff": { "type": "date", "value": "2030-02-10" }
                }),
            )
            .await;
        let page_a = doc_a.to_string();
        let page_b = doc_b.to_string();
        let poll_a = "22222222-2222-4222-8222-222222222201";
        let poll_b = "22222222-2222-4222-8222-222222222202";

        let mut crdt_a = CrdtDocument::restore(&database.state(doc_a).await, &[]).unwrap();
        crdt_a.declare_page(&page_a).unwrap();
        crdt_a.set_page_id(&page_a);
        let init_vec_first = crdt_a.state_vector();
        let prop_a = crdt_a
            .create_property(
                &page_a,
                "cutoff",
                &json!({ "type": "date", "value": "2030-01-10" }),
                1,
            )
            .unwrap();
        crdt_a
            .add_block(
                &json!({
                    "id": poll_a,
                    "type": "poll",
                    "poll": {
                        "question": "A depends on B",
                        "deadlineRef": { "$ref": page_b, "property": "cutoff" }
                    }
                }),
                None,
                None,
            )
            .unwrap();
        database
            .repository
            .append_update(doc_a, ann, &crdt_a.encode_state_since(&init_vec_first))
            .await
            .unwrap()
            .unwrap();

        let mut crdt_b = CrdtDocument::restore(&database.state(doc_b).await, &[]).unwrap();
        crdt_b.declare_page(&page_b).unwrap();
        crdt_b.set_page_id(&page_b);
        let init_vec_second = crdt_b.state_vector();
        let prop_b = crdt_b
            .create_property(
                &page_b,
                "cutoff",
                &json!({ "type": "date", "value": "2030-02-10" }),
                1,
            )
            .unwrap();
        crdt_b
            .add_block(
                &json!({
                    "id": poll_b,
                    "type": "poll",
                    "poll": {
                        "question": "B depends on A",
                        "deadlineRef": { "$ref": page_a, "property": "cutoff" }
                    }
                }),
                None,
                None,
            )
            .unwrap();
        database
            .repository
            .append_update(doc_b, ann, &crdt_b.encode_state_since(&init_vec_second))
            .await
            .unwrap()
            .unwrap();

        let rounds = 20u32;
        for round in 1..=rounds {
            let day_a = format!("2031-03-{:02}", (round % 28) + 1);
            let day_b = format!("2031-04-{:02}", (round % 28) + 1);

            let first_sv = crdt_a.state_vector();
            crdt_a
                .set_property_value(&prop_a, &json!({ "type": "date", "value": day_a }))
                .unwrap();
            crdt_a
                .patch_block(
                    poll_a,
                    &json!({
                        "poll": {
                            "question": format!("A round {round}"),
                            "deadlineRef": { "$ref": page_b, "property": "cutoff" }
                        }
                    }),
                )
                .unwrap();
            let first_delta = crdt_a.encode_state_since(&first_sv);

            let second_sv = crdt_b.state_vector();
            crdt_b
                .set_property_value(&prop_b, &json!({ "type": "date", "value": day_b }))
                .unwrap();
            crdt_b
                .patch_block(
                    poll_b,
                    &json!({
                        "poll": {
                            "question": format!("B round {round}"),
                            "deadlineRef": { "$ref": page_a, "property": "cutoff" }
                        }
                    }),
                )
                .unwrap();
            let second_delta = crdt_b.encode_state_since(&second_sv);

            let (res_a, res_b) = tokio::join!(
                database.repository.append_update(doc_a, ann, &first_delta),
                database.repository.append_update(doc_b, ann, &second_delta),
            );
            res_a
                .unwrap_or_else(|err| panic!("round {round} doc_a update failed: {err}"))
                .unwrap();
            res_b
                .unwrap_or_else(|err| panic!("round {round} doc_b update failed: {err}"))
                .unwrap();
        }

        for round in 1..=6u32 {
            let first_rm_sv = crdt_a.state_vector();
            crdt_a
                .set_property_value(
                    &prop_a,
                    &json!({ "type": "date", "value": format!("2032-05-{:02}", round) }),
                )
                .unwrap();
            crdt_a.remove_block(poll_a).unwrap();
            let first_rm_delta = crdt_a.encode_state_since(&first_rm_sv);

            let second_rm_sv = crdt_b.state_vector();
            crdt_b
                .set_property_value(
                    &prop_b,
                    &json!({ "type": "date", "value": format!("2032-06-{:02}", round) }),
                )
                .unwrap();
            crdt_b.remove_block(poll_b).unwrap();
            let second_rm_delta = crdt_b.encode_state_since(&second_rm_sv);

            let (rm_a, rm_b) = tokio::join!(
                database
                    .repository
                    .append_update(doc_a, ann, &first_rm_delta),
                database
                    .repository
                    .append_update(doc_b, ann, &second_rm_delta),
            );
            rm_a.unwrap_or_else(|err| panic!("remove round {round} doc_a failed: {err}"))
                .unwrap();
            rm_b.unwrap_or_else(|err| panic!("remove round {round} doc_b failed: {err}"))
                .unwrap();

            let first_add_sv = crdt_a.state_vector();
            crdt_a
                .set_property_value(
                    &prop_a,
                    &json!({ "type": "date", "value": format!("2032-07-{:02}", round) }),
                )
                .unwrap();
            crdt_a
                .add_block(
                    &json!({
                        "id": poll_a,
                        "type": "poll",
                        "poll": {
                            "question": format!("A restored {round}"),
                            "deadlineRef": { "$ref": page_b, "property": "cutoff" }
                        }
                    }),
                    None,
                    None,
                )
                .unwrap();
            let first_add_delta = crdt_a.encode_state_since(&first_add_sv);

            let second_add_sv = crdt_b.state_vector();
            crdt_b
                .set_property_value(
                    &prop_b,
                    &json!({ "type": "date", "value": format!("2032-08-{:02}", round) }),
                )
                .unwrap();
            crdt_b
                .add_block(
                    &json!({
                        "id": poll_b,
                        "type": "poll",
                        "poll": {
                            "question": format!("B restored {round}"),
                            "deadlineRef": { "$ref": page_a, "property": "cutoff" }
                        }
                    }),
                    None,
                    None,
                )
                .unwrap();
            let second_add_delta = crdt_b.encode_state_since(&second_add_sv);

            let (add_a, add_b) = tokio::join!(
                database
                    .repository
                    .append_update(doc_a, ann, &first_add_delta),
                database
                    .repository
                    .append_update(doc_b, ann, &second_add_delta),
            );
            add_a
                .unwrap_or_else(|err| panic!("re-add round {round} doc_a failed: {err}"))
                .unwrap();
            add_b
                .unwrap_or_else(|err| panic!("re-add round {round} doc_b failed: {err}"))
                .unwrap();
        }

        let fire_a: Option<chrono::DateTime<Utc>> = sqlx::query_scalar(
            "SELECT fire_at FROM document_triggers \
             WHERE document_id = $1 AND owner_id = $2",
        )
        .bind(doc_a.as_uuid())
        .bind(poll_a)
        .fetch_one(&database.pool)
        .await
        .unwrap();
        let fire_b: Option<chrono::DateTime<Utc>> = sqlx::query_scalar(
            "SELECT fire_at FROM document_triggers \
             WHERE document_id = $1 AND owner_id = $2",
        )
        .bind(doc_b.as_uuid())
        .bind(poll_b)
        .fetch_one(&database.pool)
        .await
        .unwrap();
        assert_eq!(
            fire_a.unwrap().to_rfc3339(),
            "2032-08-07T00:00:00+00:00",
            "doc_a trigger must match doc_b's final committed cutoff without lost updates"
        );
        assert_eq!(
            fire_b.unwrap().to_rfc3339(),
            "2032-07-07T00:00:00+00:00",
            "doc_b trigger must match doc_a's final committed cutoff without lost updates"
        );
    })
    .await;
}

#[tokio::test]
async fn postgres_trashed_document_list_automations_clears_next_run_at_until_restored() {
    with_database(|database| async move {
        let ann = UserId::new();
        database.ensure_user(ann).await;
        let doc = database
            .repository
            .create_document(&json!({ "content_type": "page" }))
            .await
            .unwrap();
        let def = json!({
            "name": "Stamp",
            "context": { "stamp": { "kind": "property", "name": "Stamp" } },
            "when": [{ "kind": "schedule", "every_minutes": 60 }],
            "then": [{ "kind": "set", "handle": "stamp", "value": "now.unix_milli()" }]
        });
        database
            .repository
            .append_update(
                doc.id,
                ann,
                &automation_of(&database.state(doc.id).await, "tick", Some(&def)),
            )
            .await
            .unwrap()
            .unwrap();

        let before = database
            .repository
            .list_document_automations(doc.id)
            .await
            .unwrap();
        assert_eq!(before.len(), 1);
        assert!(before[0].next_run_at.is_some());

        database
            .repository
            .delete_document(doc.id, ann)
            .await
            .unwrap();
        let while_trashed = database
            .repository
            .list_document_automations(doc.id)
            .await
            .unwrap();
        assert_eq!(while_trashed.len(), 1);
        assert_eq!(while_trashed[0].next_run_at, None);
        assert!(while_trashed[0].scheduled_triggers.is_empty());

        database.repository.restore_document(doc.id).await.unwrap();
        let after_restore = database
            .repository
            .list_document_automations(doc.id)
            .await
            .unwrap();
        assert_eq!(after_restore.len(), 1);
        assert!(after_restore[0].next_run_at.is_some());
    })
    .await;
}

#[tokio::test]
async fn postgres_permission_generation_bumps_on_document_metadata_and_empty_group_user_inserts() {
    with_database(|database| async move {
        use planrs::ports::repository::{
            AccessRepository as _, User, UserProfile, UserRepository as _,
        };

        let doc = database
            .repository
            .create_document(&json!({ "content_type": "page", "folder": "f1" }))
            .await
            .unwrap();

        let g0 = database.repository.permission_generation().await.unwrap();
        database
            .repository
            .update_document_properties(doc.id, &json!({ "content_type": "note" }))
            .await
            .unwrap();
        let g1 = database.repository.permission_generation().await.unwrap();
        assert!(
            g1 > g0,
            "content_type change must bump permission_generation"
        );

        database
            .repository
            .update_document_properties(
                doc.id,
                &json!({ "owner_user_id": UserId::new().to_string() }),
            )
            .await
            .unwrap();
        let g2 = database.repository.permission_generation().await.unwrap();
        assert!(
            g2 > g1,
            "owner_user_id change must bump permission_generation"
        );

        database
            .repository
            .create_user(&User {
                id: UserId::new(),
                username: "empty_groups_local".to_string(),
                password_hash: "hash".to_string(),
                groups: Vec::new(),
                profile: UserProfile::default(),
                oidc_managed: false,
            })
            .await
            .unwrap();
        let g3 = database.repository.permission_generation().await.unwrap();
        assert!(
            g3 > g2,
            "create_user with empty groups must bump permission_generation"
        );

        database
            .repository
            .create_user_with_identity(
                &User {
                    id: UserId::new(),
                    username: "empty_groups_oidc".to_string(),
                    password_hash: String::new(),
                    groups: Vec::new(),
                    profile: UserProfile::default(),
                    oidc_managed: true,
                },
                &[],
                "https://issuer.example",
                "sub-pg-empty",
            )
            .await
            .unwrap();
        let g4 = database.repository.permission_generation().await.unwrap();
        assert!(
            g4 > g3,
            "create_user_with_identity with empty groups must bump permission_generation"
        );
    })
    .await;
}

#[tokio::test]
async fn postgres_batch_create_loads_folder_schema() {
    with_database(|database| async move {
        use planrs::ports::repository::DocumentBatchEntry;
        use planrs_api::{PropertySchemaEntry, PropertyType};

        let ann = UserId::new();
        database.ensure_user(ann).await;
        let schema_folder = "schema_target";
        database
            .repository
            .upsert_folder_property_schema(
                schema_folder,
                &[PropertySchemaEntry {
                    name: "Stage".to_string(),
                    property_type: PropertyType::String,
                    item_type: None,
                    options: None,
                    default_value: Some(json!({ "type": "string", "value": "triage" })),
                }],
                &[],
            )
            .await
            .unwrap();

        let created_id = DocumentId::new();
        let created = database
            .repository
            .apply_document_batch(
                ann,
                &[DocumentBatchEntry {
                    id: created_id,
                    properties: json!({
                        "content_type": "page",
                        "folder": schema_folder,
                        "title": "Schema Page"
                    }),
                    update: None,
                    relations: Vec::new(),
                    uploaded_blob: None,
                }],
            )
            .await
            .unwrap();
        assert_eq!(created.len(), 1);
        assert_eq!(created[0].properties["folder"], json!(schema_folder));
        assert_eq!(created[0].properties["title"], json!("Schema Page"));
        assert_eq!(
            created[0].properties.get("Stage"),
            Some(&json!({ "type": "string", "value": "triage" }))
        );
    })
    .await;
}

#[tokio::test]
async fn postgres_deleting_recurring_task_dismisses_unread_due_notification() {
    with_database(|database| async move {
        use planrs::ports::repository::{
            NewUserNotification, NotificationAction, NotificationKind, User, UserRepository,
        };

        let repo = &database.repository;
        repo.ensure_group("member").await.unwrap();
        let user = User::new("rec_del_user".to_string(), "hash:rec".to_string());
        repo.create_user(&user).await.unwrap();

        let doc_id = database
            .seed(user.id, json!({ "content_type": "page", "folder": "work" }))
            .await;
        let task_id = "0190a000-0000-7000-8000-000000007701";
        let now = Utc::now();
        {
            let mut crdt = CrdtDocument::restore(&database.state(doc_id).await, &[]).unwrap();
            let sv = crdt.state_vector();
            crdt.add_blocks(&[
                planrs::crdt::NewBlock {
                    block: json!({ "id": "rec-pg-1", "type": "recurring" }),
                    parent: None,
                    before: None,
                    label: None,
                },
                planrs::crdt::NewBlock {
                    block: json!({
                        "id": task_id,
                        "type": "recurring_task",
                        "title": "PG Task",
                        "schedule": { "every_minutes": 10 },
                        "scheduleMode": "fixed",
                        "rotationMode": "unassigned",
                        "assignees": [],
                        "createdAt": now.to_rfc3339(),
                    }),
                    parent: Some("rec-pg-1".to_string()),
                    before: None,
                    label: None,
                },
            ])
            .unwrap();
            repo.append_update(doc_id, user.id, &crdt.encode_state_since(&sv))
                .await
                .unwrap()
                .unwrap();
        }

        repo.insert_user_notifications(&[NewUserNotification {
            user_id: user.id,
            kind: NotificationKind::RecurringTaskDue,
            title: "Task Reminder".to_owned(),
            body: "PG Task is due".to_owned(),
            actor_id: None,
            document_id: Some(doc_id),
            action: NotificationAction::Redirect {
                document_id: doc_id.to_string(),
                block_id: Some(task_id.to_owned()),
                property: None,
                label: None,
            },
            dedup_key: Some(format!("recurring_due:{doc_id}:{task_id}:1")),
            created_at: Some(now),
        }])
        .await
        .unwrap();

        let before = repo
            .list_user_notifications(user.id, None, 10)
            .await
            .unwrap();
        assert_eq!(before.len(), 1);
        assert!(before[0].read_at.is_none());

        {
            let mut crdt = CrdtDocument::restore(&database.state(doc_id).await, &[]).unwrap();
            let sv = crdt.state_vector();
            crdt.remove_block_trees(&[task_id.to_string()]).unwrap();
            repo.append_update(doc_id, user.id, &crdt.encode_state_since(&sv))
                .await
                .unwrap()
                .unwrap();
        }

        let after = repo
            .list_user_notifications(user.id, None, 10)
            .await
            .unwrap();
        assert_eq!(after.len(), 1);
        assert!(
            after[0].read_at.is_some(),
            "Postgres sync_document_triggers must dismiss unread recurring_task_due notifications when the task block is deleted"
        );
    })
    .await;
}

#[tokio::test]
async fn postgres_list_notifications_by_dedup_keys_and_mark_recurring_read_partial_race() {
    with_database(|database| async move {
        use std::collections::HashSet;

        use planrs::ports::repository::{
            NewUserNotification, NotificationAction, NotificationKind, User, UserRepository,
        };

        let repo = &database.repository;
        repo.ensure_group("member").await.unwrap();
        let alice = User::new("notif_dedup_alice".to_string(), "hash:a".to_string());
        let bob = User::new("notif_dedup_bob".to_string(), "hash:b".to_string());
        repo.create_user(&alice).await.unwrap();
        repo.create_user(&bob).await.unwrap();

        let doc_id = database
            .seed(alice.id, json!({ "content_type": "page", "folder": "work" }))
            .await;
        let base = Utc::now() - chrono::Duration::hours(2);
        let key_1 = format!("recurring_due:{doc_id}:task-1:count:1");
        let key_2 = format!("recurring_due:{doc_id}:task-2:count:1");

        let mut rows = vec![
            NewUserNotification {
                user_id: alice.id,
                kind: NotificationKind::RecurringTaskDue,
                title: "Target 1".to_owned(),
                body: "Target 1".to_owned(),
                actor_id: None,
                document_id: Some(doc_id),
                action: NotificationAction::Redirect {
                    document_id: doc_id.to_string(),
                    block_id: Some("task-1".to_owned()),
                    property: None,
                    label: None,
                },
                dedup_key: Some(key_1.clone()),
                created_at: Some(base),
            },
            NewUserNotification {
                user_id: alice.id,
                kind: NotificationKind::RecurringTaskDue,
                title: "Target 2".to_owned(),
                body: "Target 2".to_owned(),
                actor_id: None,
                document_id: Some(doc_id),
                action: NotificationAction::Redirect {
                    document_id: doc_id.to_string(),
                    block_id: Some("task-2".to_owned()),
                    property: None,
                    label: None,
                },
                dedup_key: Some(key_2.clone()),
                created_at: Some(base + chrono::Duration::seconds(1)),
            },
            NewUserNotification {
                user_id: bob.id,
                kind: NotificationKind::RecurringTaskDue,
                title: "Bob Target".to_owned(),
                body: "Bob Target".to_owned(),
                actor_id: None,
                document_id: Some(doc_id),
                action: NotificationAction::Redirect {
                    document_id: doc_id.to_string(),
                    block_id: Some("task-1".to_owned()),
                    property: None,
                    label: None,
                },
                dedup_key: Some(key_1.clone()),
                created_at: Some(base),
            },
        ];
        for idx in 0..110i64 {
            rows.push(NewUserNotification {
                user_id: alice.id,
                kind: NotificationKind::Mention,
                title: format!("Noise {idx}"),
                body: "Noise".to_owned(),
                actor_id: Some(alice.id),
                document_id: Some(doc_id),
                action: NotificationAction::Redirect {
                    document_id: doc_id.to_string(),
                    block_id: None,
                    property: None,
                    label: None,
                },
                dedup_key: Some(format!("noise:{idx}")),
                created_at: Some(base + chrono::Duration::seconds(idx + 10)),
            });
        }
        repo.insert_user_notifications(&rows).await.unwrap();

        let by_keys = repo
            .list_user_notifications_by_dedup_keys(
                alice.id,
                &[key_1.clone(), key_2.clone(), "missing:key".to_owned()],
            )
            .await
            .unwrap();
        let found_keys: HashSet<String> = by_keys
            .iter()
            .filter_map(|item| item.dedup_key.clone())
            .collect();
        assert_eq!(by_keys.len(), 2);
        assert!(by_keys.iter().all(|item| item.user_id == alice.id));
        assert!(found_keys.contains(&key_1));
        assert!(found_keys.contains(&key_2));

        let race_task = "0190a000-0000-7000-8000-000000008801";
        let dismissed_at = Utc::now();
        repo.insert_user_notifications(&[
            NewUserNotification {
                user_id: alice.id,
                kind: NotificationKind::RecurringTaskDue,
                title: "Already dismissed by trigger sync".to_owned(),
                body: "Row A".to_owned(),
                actor_id: None,
                document_id: Some(doc_id),
                action: NotificationAction::Redirect {
                    document_id: doc_id.to_string(),
                    block_id: Some(race_task.to_owned()),
                    property: None,
                    label: None,
                },
                dedup_key: Some(format!("race:{doc_id}:{race_task}:a")),
                created_at: Some(base),
            },
            NewUserNotification {
                user_id: bob.id,
                kind: NotificationKind::RecurringTaskDue,
                title: "Still unread when mark runs".to_owned(),
                body: "Row B".to_owned(),
                actor_id: None,
                document_id: Some(doc_id),
                action: NotificationAction::Redirect {
                    document_id: doc_id.to_string(),
                    block_id: Some(race_task.to_owned()),
                    property: None,
                    label: None,
                },
                dedup_key: Some(format!("race:{doc_id}:{race_task}:b")),
                created_at: Some(base),
            },
        ])
        .await
        .unwrap();

        sqlx::query(
            "UPDATE user_notifications SET read_at = $1 \
             WHERE dedup_key = $2",
        )
        .bind(dismissed_at)
        .bind(format!("race:{doc_id}:{race_task}:a"))
        .execute(&database.pool)
        .await
        .unwrap();

        let dismissed = repo
            .mark_recurring_task_notifications_read(
                doc_id,
                &[race_task.to_owned()],
                dismissed_at,
            )
            .await
            .unwrap();
        let dismissed_users: HashSet<_> = dismissed.iter().map(|item| item.user_id).collect();
        assert_eq!(
            dismissed.len(),
            2,
            "partial-update race must return both previously-marked and newly-marked rows for broadcast"
        );
        assert!(dismissed_users.contains(&alice.id));
        assert!(dismissed_users.contains(&bob.id));
        assert!(dismissed.iter().all(|item| item.read_at.is_some()));
    })
    .await;
}

fn assert_pg_code(err: &sqlx::Error, expected_code: &str, label: &str) {
    let db_err = err
        .as_database_error()
        .unwrap_or_else(|| panic!("{label}: expected database error, got {err:?}"));
    assert_eq!(
        db_err.code().as_deref(),
        Some(expected_code),
        "{label}: unexpected SQLSTATE ({db_err})"
    );
}

#[tokio::test]
async fn postgres_live_documents_normalization_rejects_and_cascades_trashed_runtime_rows() {
    with_database(|database| async move {
        use planrs::ports::repository::{
            NewUserNotification, NotificationAction, NotificationKind, User, UserRepository,
        };

        let repo = &database.repository;
        repo.ensure_group("member").await.unwrap();
        let alice = User::new("norm_alice".to_owned(), "hash:a".to_owned());
        repo.create_user(&alice).await.unwrap();

        let doc_a = database
            .seed(
                alice.id,
                json!({ "content_type": "page", "folder": "work" }),
            )
            .await;
        let doc_b = database
            .seed(
                alice.id,
                json!({
                    "content_type": "page",
                    "folder": "work",
                    "cutoff": { "type": "date", "value": "2032-06-10" }
                }),
            )
            .await;
        let doc_c = database
            .seed(
                alice.id,
                json!({ "content_type": "page", "folder": "work" }),
            )
            .await;

        let poll_a = "33333333-3333-4333-8333-333333333301";
        let page_a = doc_a.to_string();
        let mut crdt_a = CrdtDocument::restore(&database.state(doc_a).await, &[]).unwrap();
        crdt_a.declare_page(&page_a).unwrap();
        let sv_a = crdt_a.state_vector();
        let prop_a = crdt_a
            .create_property(&page_a, "Out", &json!({ "type": "string", "value": "" }), 1)
            .unwrap();
        crdt_a
            .add_block(
                &json!({
                    "id": poll_a,
                    "type": "poll",
                    "poll": { "question": "A?", "deadline": "2032-05-01T00:00:00Z" }
                }),
                None,
                None,
            )
            .unwrap();
        let chip_a = format!(r#"<value block="{poll_a}" doc="{page_a}"/>"#);
        crdt_a.set_automation("sched_a", &stamp(30)).unwrap();
        crdt_a
            .set_automation(
                "poll_a",
                &json!({
                    "name": "Poll A",
                    "enabled": true,
                    "rules": [{
                        "on": format!(r#"<expression v="1">{chip_a}.deadline</expression>"#),
                        "then": [{
                            "kind": "set",
                            "target": { "value": { "doc": page_a, "property": prop_a } },
                            "value": r#"<expression v="1">trigger.deadline</expression>"#
                        }]
                    }]
                }),
            )
            .unwrap();
        repo.append_update(doc_a, alice.id, &crdt_a.encode_state_since(&sv_a))
            .await
            .unwrap()
            .unwrap();

        let poll_c = "33333333-3333-4333-8333-333333333302";
        let page_c = doc_c.to_string();
        let mut crdt_c = CrdtDocument::restore(&database.state(doc_c).await, &[]).unwrap();
        crdt_c.declare_page(&page_c).unwrap();
        let sv_c = crdt_c.state_vector();
        let prop_c = crdt_c
            .create_property(&page_c, "Out", &json!({ "type": "string", "value": "" }), 1)
            .unwrap();
        crdt_c
            .add_block(
                &json!({
                    "id": poll_c,
                    "type": "poll",
                    "poll": {
                        "question": "Depends on B?",
                        "deadlineRef": { "$ref": doc_b.to_string(), "property": "cutoff" }
                    }
                }),
                None,
                None,
            )
            .unwrap();
        let chip_c = format!(r#"<value block="{poll_c}" doc="{page_c}"/>"#);
        crdt_c
            .set_automation(
                "poll_c",
                &json!({
                    "name": "Poll C",
                    "enabled": true,
                    "rules": [{
                        "on": format!(r#"<expression v="1">{chip_c}.deadline</expression>"#),
                        "then": [{
                            "kind": "set",
                            "target": { "value": { "doc": page_c, "property": prop_c } },
                            "value": r#"<expression v="1">trigger.deadline</expression>"#
                        }]
                    }]
                }),
            )
            .unwrap();
        repo.append_update(doc_c, alice.id, &crdt_c.encode_state_since(&sv_c))
            .await
            .unwrap()
            .unwrap();

        repo.insert_user_notifications(&[
            NewUserNotification {
                user_id: alice.id,
                kind: NotificationKind::Mention,
                title: "A mention".to_owned(),
                body: "On A".to_owned(),
                actor_id: Some(alice.id),
                document_id: Some(doc_a),
                action: NotificationAction::Redirect {
                    document_id: doc_a.to_string(),
                    block_id: Some(poll_a.to_owned()),
                    property: None,
                    label: None,
                },
                dedup_key: Some("norm:a".to_owned()),
                created_at: None,
            },
            NewUserNotification {
                user_id: alice.id,
                kind: NotificationKind::Automation,
                title: "C pointing at B".to_owned(),
                body: "Cross-doc".to_owned(),
                actor_id: None,
                document_id: Some(doc_c),
                action: NotificationAction::Redirect {
                    document_id: doc_b.to_string(),
                    block_id: Some("secret-b".to_owned()),
                    property: Some("cutoff".to_owned()),
                    label: Some("Open B".to_owned()),
                },
                dedup_key: Some("norm:c-to-b".to_owned()),
                created_at: None,
            },
        ])
        .await
        .unwrap();

        sqlx::query("UPDATE documents SET deleted_at = now() WHERE id = $1")
            .bind(doc_a.as_uuid())
            .execute(&database.pool)
            .await
            .unwrap();

        let counts: (i64, i64, i64, i64, i64, i64, i64, i64) = sqlx::query_as(
            "SELECT \
                 (SELECT count(*) FROM live_documents WHERE document_id = $1), \
                 (SELECT count(*) FROM active_automation_schedules WHERE document_id = $1), \
                 (SELECT count(*) FROM automation_trigger_subscriptions WHERE document_id = $1), \
                 (SELECT count(*) FROM document_trigger_index WHERE document_id = $1), \
                 (SELECT count(*) FROM document_trigger_owners WHERE document_id = $1), \
                 (SELECT count(*) FROM document_triggers WHERE document_id = $1), \
                 (SELECT count(*) FROM user_notifications WHERE document_id = $1), \
                 (SELECT count(*) FROM document_automations WHERE document_id = $1)",
        )
        .bind(doc_a.as_uuid())
        .fetch_one(&database.pool)
        .await
        .unwrap();
        assert_eq!(counts, (0, 0, 0, 0, 0, 0, 0, 2));

        assert_pg_code(
            &sqlx::query("INSERT INTO live_documents (document_id) VALUES ($1)")
                .bind(doc_a.as_uuid())
                .execute(&database.pool)
                .await
                .unwrap_err(),
            "23514",
            "guard_live_document must reject trashed document",
        );
        assert_pg_code(
            &sqlx::query(
                "INSERT INTO active_automation_schedules \
                     (document_id, automation_id, next_run_at) \
                 VALUES ($1, 'sched_a', now())",
            )
            .bind(doc_a.as_uuid())
            .execute(&database.pool)
            .await
            .unwrap_err(),
            "23503",
            "active_automation_schedules FK must reject trashed document",
        );
        assert_pg_code(
            &sqlx::query(
                "INSERT INTO automation_trigger_subscriptions \
                     (document_id, automation_id, target_owner_kind, target_owner_id, \
                      trigger_kind, match_scope, inputs_json) \
                 VALUES ($1, 'poll_a', 'block', $2, 'poll.deadline', 'exact', '{}')",
            )
            .bind(doc_a.as_uuid())
            .bind(poll_a)
            .execute(&database.pool)
            .await
            .unwrap_err(),
            "23503",
            "automation_trigger_subscriptions FK must reject trashed document",
        );
        assert_pg_code(
            &sqlx::query(
                "INSERT INTO document_trigger_index (document_id, indexed) VALUES ($1, true)",
            )
            .bind(doc_a.as_uuid())
            .execute(&database.pool)
            .await
            .unwrap_err(),
            "23503",
            "document_trigger_index FK must reject trashed document",
        );
        assert_pg_code(
            &sqlx::query(
                "INSERT INTO document_trigger_owners \
                     (document_id, owner_kind, owner_id, owner_type) \
                 VALUES ($1, 'block', 'b1', 'poll')",
            )
            .bind(doc_a.as_uuid())
            .execute(&database.pool)
            .await
            .unwrap_err(),
            "23503",
            "document_trigger_owners FK must reject trashed document",
        );
        assert_pg_code(
            &sqlx::query(
                "INSERT INTO user_notifications \
                     (id, user_id, kind, title, body, document_id, action_json) \
                 VALUES ($1, $2, 'mention', 'Bad', '', $3, $4)",
            )
            .bind(uuid::Uuid::now_v7())
            .bind(alice.id.as_uuid())
            .bind(doc_a.as_uuid())
            .bind(json!({ "kind": "redirect", "document_id": doc_a.to_string() }))
            .execute(&database.pool)
            .await
            .unwrap_err(),
            "23503",
            "user_notifications FK must reject trashed document",
        );
        assert_pg_code(
            &sqlx::query(
                "INSERT INTO user_notifications \
                     (id, user_id, kind, title, body, document_id, action_json) \
                 VALUES ($1, $2, 'mention', 'Null Doc', '', NULL, $3)",
            )
            .bind(uuid::Uuid::now_v7())
            .bind(alice.id.as_uuid())
            .bind(json!({ "kind": "redirect", "document_id": doc_a.to_string() }))
            .execute(&database.pool)
            .await
            .unwrap_err(),
            "23514",
            "user_notifications CHECK must require document_id for document-scoped kinds",
        );

        sqlx::query("UPDATE documents SET deleted_at = now() WHERE id = $1")
            .bind(doc_b.as_uuid())
            .execute(&database.pool)
            .await
            .unwrap();

        let sanitized_notif: (Option<uuid::Uuid>, Value) = sqlx::query_as(
            "SELECT target_document_id, action_json \
             FROM user_notifications \
             WHERE user_id = $1 AND dedup_key = 'norm:c-to-b'",
        )
        .bind(alice.id.as_uuid())
        .fetch_one(&database.pool)
        .await
        .unwrap();
        assert_eq!(sanitized_notif.0, None);
        assert_eq!(
            sanitized_notif.1,
            json!({ "kind": "redirect", "document_id": doc_c.to_string() })
        );

        let cleared_dep: (Option<chrono::DateTime<Utc>>, Option<String>) = sqlx::query_as(
            "SELECT fire_at, occurrence_key \
             FROM document_triggers \
             WHERE document_id = $1 AND owner_id = $2",
        )
        .bind(doc_c.as_uuid())
        .bind(poll_c)
        .fetch_one(&database.pool)
        .await
        .unwrap();
        assert_eq!(cleared_dep, (None, None));
    })
    .await;
}

#[tokio::test]
async fn postgres_restore_recomputes_future_schedule_and_preserves_trigger_firing_history() {
    with_database(|database| async move {
        use planrs::ports::repository::{
            NewUserNotification, NotificationAction, NotificationKind, User, UserRepository,
        };

        let repo = &database.repository;
        repo.ensure_group("member").await.unwrap();
        let alice = User::new("restore_norm_alice".to_owned(), "hash:r".to_owned());
        repo.create_user(&alice).await.unwrap();

        let doc_id = database
            .seed(
                alice.id,
                json!({ "content_type": "page", "folder": "work" }),
            )
            .await;
        let page = doc_id.to_string();
        let fired_poll = "44444444-4444-4444-8444-444444444401";
        let future_poll = "44444444-4444-4444-8444-444444444402";
        let mut crdt = CrdtDocument::restore(&database.state(doc_id).await, &[]).unwrap();
        crdt.declare_page(&page).unwrap();
        let sv1 = crdt.state_vector();
        let out_prop = crdt
            .create_property(&page, "Out", &json!({ "type": "string", "value": "" }), 1)
            .unwrap();
        let fired_deadline = (Utc::now() + chrono::Duration::seconds(30))
            .format("%Y-%m-%dT%H:%M:%SZ")
            .to_string();
        crdt.add_block(
            &json!({
                "id": fired_poll,
                "type": "poll",
                "poll": { "question": "Fired?", "deadline": fired_deadline }
            }),
            None,
            None,
        )
        .unwrap();
        crdt.add_block(
            &json!({
                "id": future_poll,
                "type": "poll",
                "poll": { "question": "Future?", "deadline": "2035-05-01T00:00:00Z" }
            }),
            None,
            None,
        )
        .unwrap();
        let chip_fired = format!(r#"<value block="{fired_poll}" doc="{page}"/>"#);
        let chip_future = format!(r#"<value block="{future_poll}" doc="{page}"/>"#);
        crdt.set_automation("hourly", &stamp(60)).unwrap();
        crdt.set_automation(
            "on_fired_poll",
            &json!({
                "name": "On Fired Poll",
                "enabled": true,
                "rules": [{
                    "on": format!(r#"<expression v="1">{chip_fired}.deadline</expression>"#),
                    "then": [{
                        "kind": "set",
                        "target": { "value": { "doc": page, "property": out_prop } },
                        "value": r#"<expression v="1">trigger.deadline</expression>"#
                    }]
                }]
            }),
        )
        .unwrap();
        crdt.set_automation(
            "on_future_poll",
            &json!({
                "name": "On Future Poll",
                "enabled": true,
                "rules": [{
                    "on": format!(r#"<expression v="1">{chip_future}.deadline</expression>"#),
                    "then": [{
                        "kind": "set",
                        "target": { "value": { "doc": page, "property": out_prop } },
                        "value": r#"<expression v="1">trigger.deadline</expression>"#
                    }]
                }]
            }),
        )
        .unwrap();
        repo.append_update(doc_id, alice.id, &crdt.encode_state_since(&sv1))
            .await
            .unwrap()
            .unwrap();

        let claim_at = Utc::now() + chrono::Duration::minutes(2);
        let claimed = repo.claim_due_triggers(claim_at, 10).await.unwrap();
        assert_eq!(claimed.len(), 1);
        assert_eq!(claimed[0].owner_id, fired_poll);

        repo.insert_user_notifications(&[NewUserNotification {
            user_id: alice.id,
            kind: NotificationKind::Mention,
            title: "Before trash".to_owned(),
            body: "Deleted on trash".to_owned(),
            actor_id: Some(alice.id),
            document_id: Some(doc_id),
            action: NotificationAction::Redirect {
                document_id: doc_id.to_string(),
                block_id: None,
                property: None,
                label: None,
            },
            dedup_key: Some("restore-norm:mention".to_owned()),
            created_at: None,
        }])
        .await
        .unwrap();

        sqlx::query(
            "UPDATE active_automation_schedules \
             SET next_run_at = now() - interval '2 days' \
             WHERE document_id = $1 AND automation_id = 'hourly'",
        )
        .bind(doc_id.as_uuid())
        .execute(&database.pool)
        .await
        .unwrap();

        let deleted = repo
            .delete_document_subtree(doc_id, alice.id)
            .await
            .unwrap();
        assert_eq!(deleted.document_ids, vec![doc_id]);
        assert_eq!(deleted.notified_user_ids, vec![alice.id]);

        let firings_while_trashed: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM document_trigger_firings WHERE document_id = $1",
        )
        .bind(doc_id.as_uuid())
        .fetch_one(&database.pool)
        .await
        .unwrap();
        assert_eq!(firings_while_trashed, 1);

        let before_restore = Utc::now();
        repo.restore_document_returning_ids(doc_id).await.unwrap();

        let due_autos = repo
            .claim_due_automations(before_restore, 10)
            .await
            .unwrap();
        assert!(
            due_autos.is_empty(),
            "restored automation must be scheduled in the future, not fire overdue trashed runs"
        );
        let listed = repo.list_document_automations(doc_id).await.unwrap();
        let hourly = listed.iter().find(|a| a.automation == "hourly").unwrap();
        assert!(hourly.next_run_at.is_some_and(|at| at > before_restore));
        let future_auto = listed
            .iter()
            .find(|a| a.automation == "on_future_poll")
            .unwrap();
        assert_eq!(future_auto.scheduled_triggers.len(), 1);
        let fired_auto = listed
            .iter()
            .find(|a| a.automation == "on_fired_poll")
            .unwrap();
        assert!(
            fired_auto.scheduled_triggers.is_empty(),
            "already-fired trigger must stay fired after soft-delete and restore"
        );
        let re_claimed = repo.claim_due_triggers(claim_at, 10).await.unwrap();
        assert!(
            re_claimed.is_empty(),
            "already-fired trigger must not re-fire after restore"
        );
        assert!(
            repo.list_user_notifications(alice.id, None, 10)
                .await
                .unwrap()
                .is_empty()
        );
    })
    .await;
}

#[tokio::test]
async fn postgres_migration_202612210002_upgrades_legacy_dirty_trashed_state_cleanly() {
    use sqlx::{Connection as _, PgConnection};

    let Ok(url) = std::env::var("PLANRS_TEST_DATABASE_URL") else {
        return;
    };
    let schema = format!(
        "planrs_upgrade_norm_{}_{}",
        std::process::id(),
        uuid::Uuid::now_v7().simple()
    );
    let mut admin = PgConnection::connect(&url).await.unwrap();
    sqlx::query(sqlx::AssertSqlSafe(format!("CREATE SCHEMA \"{schema}\"")))
        .execute(&mut admin)
        .await
        .unwrap();

    let mut conn = PgConnection::connect(&url).await.unwrap();
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "SET search_path TO \"{schema}\", public"
    )))
    .execute(&mut conn)
    .await
    .unwrap();

    let mut migration_paths: Vec<std::path::PathBuf> =
        std::fs::read_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/migrations"))
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("sql"))
            .collect();
    migration_paths.sort();

    let target_name = "202612210002_normalize_live_document_runtime.sql";
    let mut target_sql = None;
    for path in migration_paths {
        let name = path.file_name().unwrap().to_string_lossy().to_string();
        let sql = std::fs::read_to_string(&path).unwrap();
        if name == target_name {
            target_sql = Some(sql);
            break;
        }
        sqlx::raw_sql(sqlx::AssertSqlSafe(sql))
            .execute(&mut conn)
            .await
            .unwrap();
    }
    let target_sql = target_sql.expect("202612210002 migration exists");

    let user_id = uuid::Uuid::now_v7();
    let live_doc = uuid::Uuid::now_v7();
    let trashed_doc = uuid::Uuid::now_v7();
    sqlx::query("INSERT INTO users (id, username, password_hash) VALUES ($1, 'legacy', 'h')")
        .bind(user_id)
        .execute(&mut conn)
        .await
        .unwrap();
    sqlx::query("INSERT INTO documents (id, snapshot, properties) VALUES ($1, $2, $3)")
        .bind(live_doc)
        .bind(b"\x00\x00".as_slice())
        .bind(json!({ "content_type": "page" }))
        .execute(&mut conn)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO documents (id, snapshot, properties, deleted_at) \
         VALUES ($1, $2, $3, now())",
    )
    .bind(trashed_doc)
    .bind(b"\x00\x00".as_slice())
    .bind(json!({ "content_type": "page" }))
    .execute(&mut conn)
    .await
    .unwrap();
    for (doc, auto_id, next_at, err) in [
        (live_doc, "live_auto", Some(Utc::now()), None::<&str>),
        (
            trashed_doc,
            "trashed_auto",
            Some(Utc::now()),
            Some("legacy err"),
        ),
    ] {
        sqlx::query(
            "INSERT INTO document_automations \
                 (document_id, automation_id, author_id, definition, next_run_at, schedule_error) \
             VALUES ($1, $2, $3, '{}'::jsonb, $4, $5)",
        )
        .bind(doc)
        .bind(auto_id)
        .bind(user_id)
        .bind(next_at)
        .bind(err)
        .execute(&mut conn)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO automation_trigger_subscriptions \
                 (document_id, automation_id, target_owner_kind, target_owner_id, \
                  trigger_kind, match_scope, inputs_json) \
             VALUES ($1, $2, 'block', 'blk', 'poll.deadline', 'exact', '{}')",
        )
        .bind(doc)
        .bind(auto_id)
        .execute(&mut conn)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO document_trigger_index (document_id, indexed) VALUES ($1, true) \
             ON CONFLICT (document_id) DO NOTHING",
        )
        .bind(doc)
        .execute(&mut conn)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO document_trigger_owners \
                 (document_id, owner_kind, owner_id, owner_type) \
             VALUES ($1, 'block', 'blk', 'poll')",
        )
        .bind(doc)
        .execute(&mut conn)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO document_triggers \
                 (document_id, owner_kind, owner_id, trigger_kind, slot_key, \
                  recurrence_kind, missed_policy, locality, fire_at, occurrence_key, \
                  last_fired_occurrence_key, last_fired_at, spec_hash) \
             VALUES ($1, 'block', 'blk', 'poll.deadline', '', \
                     'one_shot', 'suppress_past_on_learn', 'server_only', now(), 'occ:1', \
                     'occ:1', now(), 'h1')",
        )
        .bind(doc)
        .execute(&mut conn)
        .await
        .unwrap();
    }
    sqlx::query(
        "INSERT INTO user_notifications \
             (id, user_id, kind, title, body, document_id, action_json) \
         VALUES \
             ($1, $4, 'mention', 'Dirty trashed', '', $2, $5), \
             ($6, $4, 'automation', 'Cross to trashed', '', $3, $7), \
             ($8, $4, 'mention', 'Orphan null doc', '', NULL, $5)",
    )
    .bind(uuid::Uuid::now_v7())
    .bind(trashed_doc)
    .bind(live_doc)
    .bind(user_id)
    .bind(json!({ "kind": "redirect", "document_id": trashed_doc.to_string() }))
    .bind(uuid::Uuid::now_v7())
    .bind(json!({
        "kind": "redirect",
        "document_id": trashed_doc.to_string(),
        "block_id": "secret-blk"
    }))
    .bind(uuid::Uuid::now_v7())
    .execute(&mut conn)
    .await
    .unwrap();

    sqlx::raw_sql(sqlx::AssertSqlSafe(target_sql))
        .execute(&mut conn)
        .await
        .unwrap();

    let summary: (i64, i64, i64, i64, i64, i64) = sqlx::query_as(
        "SELECT \
             (SELECT count(*) FROM live_documents), \
             (SELECT count(*) FROM active_automation_schedules), \
             (SELECT count(*) FROM automation_trigger_subscriptions), \
             (SELECT count(*) FROM document_triggers), \
             (SELECT count(*) FROM document_trigger_firings), \
             (SELECT count(*) FROM user_notifications)",
    )
    .fetch_one(&mut conn)
    .await
    .unwrap();
    assert_eq!(summary, (1, 1, 1, 1, 2, 1));

    let remaining_notif: (uuid::Uuid, Option<uuid::Uuid>, Value) = sqlx::query_as(
        "SELECT document_id, target_document_id, action_json FROM user_notifications",
    )
    .fetch_one(&mut conn)
    .await
    .unwrap();
    assert_eq!(remaining_notif.0, live_doc);
    assert_eq!(remaining_notif.1, None);
    assert_eq!(
        remaining_notif.2,
        json!({ "kind": "redirect", "document_id": live_doc.to_string() })
    );

    drop(conn);
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "DROP SCHEMA IF EXISTS \"{schema}\" CASCADE"
    )))
    .execute(&mut admin)
    .await
    .unwrap();
}
