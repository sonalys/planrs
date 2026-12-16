use std::time::Duration;

use chrono::{TimeZone, Utc};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{
    PoolConfig,
    batch::{batch_rows, conflicting_entry},
    copy::{BinaryCopy, CopyError, decode},
    is_transient_connect_error, run_uncancellable, setting_milliseconds,
};
use crate::ports::repository::{
    ClientOwners, DocumentBatchEntry, DocumentId, DocumentSummary, PlannedDocument, SubjectId,
    UserId,
};

fn entry(relations: &[(&SubjectId, &str)]) -> DocumentBatchEntry {
    DocumentBatchEntry {
        id: DocumentId::new(),
        source: None,
        properties: json!({}),
        update: None,
        relations: relations
            .iter()
            .map(|(subject, relation)| ((*subject).clone(), (*relation).to_string()))
            .collect(),
        uploaded_blob: None,
    }
}
fn field(
    write: impl FnOnce(&mut BinaryCopy) -> Result<&mut BinaryCopy, CopyError>,
) -> Option<Vec<u8>> {
    let mut copy = BinaryCopy::new(1);
    write(copy.row().unwrap()).unwrap();
    decode(&copy.finish().unwrap()).remove(0).remove(0)
}
#[test]
fn batch_rows_carry_final_values_and_merge_rows_that_share_a_key() {
    let author = UserId::new();
    let actor = UserId::new();
    let author_subject = SubjectId::user(author);
    let actor_subject = SubjectId::user(actor);
    let created_at = Utc.with_ymd_and_hms(2026, 11, 30, 9, 0, 0).unwrap();
    let edited_at = created_at + chrono::Duration::microseconds(7);

    let entries = [
        entry(&[(&actor_subject, "owner")]),
        entry(&[(&author_subject, "owner"), (&actor_subject, "viewer")]),
        entry(&[
            (&actor_subject, "viewer"),
            (&SubjectId::public(), "viewer"),
            (&actor_subject, "owner"),
        ]),
    ];
    let planned = vec![
        PlannedDocument {
            state: vec![0, 0],
            properties: json!({ "content_type": "page" }),
            author_id: None,
            events: Vec::new(),
            updated: false,
            clients: ClientOwners::new(),
            mentions: Vec::new(),
            commenters: Vec::new(),
            automations: Vec::new(),
            triggers: planrs_automation::DocumentTriggerProjection::default(),
            search_chunks: std::collections::BTreeMap::new(),
        },
        PlannedDocument {
            state: vec![1, 0, 92, 10],
            properties: json!({ "title": "a \"b\"\n" }),
            author_id: Some(author),
            events: vec![(author, vec![1]), (actor, vec![2])],
            updated: true,
            clients: ClientOwners::from([(7, Some(actor)), (9, None)]),
            mentions: vec![author, actor],
            commenters: vec![actor, author],
            automations: Vec::new(),
            triggers: planrs_automation::DocumentTriggerProjection::default(),
            search_chunks: std::collections::BTreeMap::new(),
        },
        PlannedDocument {
            state: vec![3],
            properties: json!({}),
            author_id: Some(actor),
            events: vec![(actor, vec![3]), (actor, vec![4])],
            updated: true,
            clients: ClientOwners::new(),
            mentions: Vec::new(),
            commenters: Vec::new(),
            automations: Vec::new(),
            triggers: planrs_automation::DocumentTriggerProjection::default(),
            search_chunks: std::collections::BTreeMap::new(),
        },
    ];
    let ids = entries
        .iter()
        .map(|entry| entry.id.as_uuid())
        .collect::<Vec<_>>();

    let rows = batch_rows(&entries, planned, &[11, 12, 15, 16], created_at, edited_at).unwrap();

    let uuid = |value: Uuid| field(|copy| copy.uuid(value));
    let int8 = |value: i64| field(|copy| copy.int8(value));
    let bytea = |value: &[u8]| field(|copy| copy.bytea(value));
    let text = |value: &str| field(|copy| copy.text(value));
    let jsonb = |value: Value| field(|copy| copy.jsonb(&value));
    let created = field(|copy| copy.timestamptz(created_at));
    let edited = field(|copy| copy.timestamptz(edited_at));
    let current = field(|copy| copy.bool(true));
    assert_eq!(
        decode(&rows.documents.finish().unwrap()),
        vec![
            vec![
                uuid(ids[0]),
                bytea(&[0, 0]),
                int8(0),
                current.clone(),
                jsonb(json!({ "content_type": "page" })),
                created.clone(),
                created.clone(),
                None,
                jsonb(json!({})),
            ],
            vec![
                uuid(ids[1]),
                bytea(&[1, 0, 92, 10]),
                int8(12),
                current.clone(),
                jsonb(json!({ "title": "a \"b\"\n" })),
                created.clone(),
                edited.clone(),
                uuid(author.as_uuid()),
                jsonb(json!({ "7": actor.to_string(), "9": null })),
            ],
            vec![
                uuid(ids[2]),
                bytea(&[3]),
                int8(16),
                current,
                jsonb(json!({})),
                created.clone(),
                edited,
                uuid(actor.as_uuid()),
                jsonb(json!({})),
            ],
        ]
    );
    assert_eq!(
        decode(&rows.updates.finish().unwrap()),
        [
            (11, ids[1], author, 1),
            (12, ids[1], actor, 2),
            (15, ids[2], actor, 3),
            (16, ids[2], actor, 4),
        ]
        .map(|(event_id, document, event_actor, update)| vec![
            int8(event_id),
            uuid(document),
            uuid(event_actor.as_uuid()),
            bytea(&[update]),
            created.clone(),
        ])
    );
    assert_eq!(
        decode(&rows.activity.finish().unwrap()),
        [
            (author, ids[1], 11, 1),
            (actor, ids[1], 12, 1),
            (actor, ids[2], 16, 2),
        ]
        .map(|(member, document, last_event_id, count)| vec![
            uuid(member.as_uuid()),
            uuid(document),
            int8(last_event_id),
            created.clone(),
            int8(count),
        ])
    );
    assert_eq!(
        decode(&rows.relations.finish().unwrap()),
        [
            (actor_subject.as_str(), ids[0], "owner"),
            (author_subject.as_str(), ids[1], "owner"),
            (actor_subject.as_str(), ids[1], "viewer"),
            (actor_subject.as_str(), ids[2], "owner"),
            ("*", ids[2], "viewer"),
        ]
        .map(|(subject, document, relation)| vec![
            text(subject),
            text("document"),
            text(&document.to_string()),
            text(relation),
            created.clone(),
        ])
    );
    assert_eq!(
        decode(&rows.mentions.finish().unwrap()),
        [author, actor].map(|member| vec![
            uuid(ids[1]),
            uuid(member.as_uuid()),
            field(|copy| copy.timestamptz(edited_at)),
        ])
    );
    assert_eq!(
        decode(&rows.commenters.finish().unwrap()),
        [actor, author].map(|member| vec![
            uuid(ids[1]),
            uuid(member.as_uuid()),
            field(|copy| copy.timestamptz(edited_at)),
        ])
    );

    assert_eq!(
        rows.summaries
            .iter()
            .map(|summary| (summary.id.as_uuid(), summary.created_at, summary.updated_at))
            .collect::<Vec<_>>(),
        vec![
            (ids[0], created_at, created_at),
            (ids[1], created_at, edited_at),
            (ids[2], created_at, edited_at),
        ]
    );
    assert_eq!(
        rows.summaries[1].properties,
        json!({ "title": "a \"b\"\n" })
    );
}

#[test]
fn only_an_unreachable_or_starting_server_is_worth_a_retry() {
    let refused = std::io::Error::from(std::io::ErrorKind::ConnectionRefused);
    assert!(is_transient_connect_error(&sqlx::Error::Io(refused)));
    assert!(is_transient_connect_error(&sqlx::Error::PoolTimedOut));
    assert!(!is_transient_connect_error(&sqlx::Error::Configuration(
        "bad url".into()
    )));
    assert!(!is_transient_connect_error(&sqlx::Error::Tls(
        "handshake".into()
    )));
    assert!(!is_transient_connect_error(&sqlx::Error::PoolClosed));
}
#[test]
fn pool_defaults_and_setting_values() {
    let config = PoolConfig::default();
    assert_eq!(config.warm_connections, 10);
    assert_eq!(config.max_connections, 10);
    assert_eq!(config.effective_warm_connections(), 10);
    assert_eq!(config.idle_timeout, Duration::from_secs(30));
    assert_eq!(config.warm_check_interval, Duration::from_secs(60));
    assert_eq!(config.acquire_timeout, Duration::from_secs(5));
    assert_eq!(setting_milliseconds(config.statement_timeout), "30000ms");
    assert_eq!(setting_milliseconds(config.lock_timeout), "10000ms");
    assert_eq!(
        setting_milliseconds(config.idle_in_transaction_timeout),
        "60000ms"
    );

    let smaller = PoolConfig {
        max_connections: 4,
        ..PoolConfig::default()
    };
    assert_eq!(smaller.effective_warm_connections(), 4);

    let larger = PoolConfig {
        max_connections: 25,
        ..PoolConfig::default()
    };
    assert_eq!(larger.effective_warm_connections(), 10);
}

#[test]
fn batch_rows_need_an_id_for_every_event() {
    let actor = UserId::new();
    let planned = vec![PlannedDocument {
        state: Vec::new(),
        properties: json!({}),
        author_id: Some(actor),
        events: vec![(actor, vec![1]), (actor, vec![2])],
        updated: true,
        clients: ClientOwners::new(),
        mentions: Vec::new(),
        commenters: Vec::new(),
        automations: Vec::new(),
        triggers: planrs_automation::DocumentTriggerProjection::default(),
        search_chunks: std::collections::BTreeMap::new(),
    }];
    let now = Utc::now();
    assert!(batch_rows(&[entry(&[])], planned, &[1], now, now).is_err());
}
#[test]
fn unique_violation_names_the_conflicting_entry() {
    let entries = [entry(&[]), entry(&[]), entry(&[])];
    let summary = |index: usize, content_type: &str| DocumentSummary {
        id: entries[index].id,
        created_at: Utc::now(),
        updated_at: Utc::now(),
        deleted_at: None,
        deleted_by: None,
        properties: json!({ "content_type": content_type }),
    };
    let pages = [summary(0, "page"), summary(1, "page"), summary(2, "page")];
    assert_eq!(
        conflicting_entry(
            &format!("Key (id)=({}) already exists.", entries[1].id),
            &entries,
            &pages
        ),
        Some(entries[1].id)
    );
    let indexes = [
        summary(0, "page"),
        summary(1, "workspace-index"),
        summary(2, "workspace-index"),
    ];
    assert_eq!(
        conflicting_entry(
            "Key ((properties ->> 'content_type'::text))=(workspace-index) already exists.",
            &entries,
            &indexes
        ),
        Some(entries[2].id)
    );
    assert_eq!(conflicting_entry("", &entries, &pages), Some(entries[0].id));
}

#[tokio::test]
async fn run_uncancellable_finishes_when_caller_is_cancelled() {
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = tokio::sync::oneshot::channel();
    let (done_tx, done_rx) = tokio::sync::oneshot::channel();

    let caller = tokio::spawn(run_uncancellable(
        async move {
            let _ = started_tx.send(());
            let _ = release_rx.await;
            let _ = done_tx.send(());
            Ok(())
        },
        "Test commit",
    ));

    started_rx.await.unwrap();
    caller.abort();
    let _ = caller.await;

    release_tx.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(2), done_rx)
        .await
        .expect("inner future should finish after caller cancellation")
        .unwrap();
}

#[tokio::test]
async fn run_uncancellable_preserves_current_tracing_span() {
    use tracing::Instrument as _;

    crate::telemetry::enable_scoped_subscribers();
    let subscriber = tracing_subscriber::registry();
    let _guard = tracing::subscriber::set_default(subscriber);
    let span = tracing::info_span!("tx_commit_parent");
    let observed = run_uncancellable(
        async {
            Ok(tracing::Span::current()
                .metadata()
                .map(tracing::Metadata::name))
        },
        "Test commit",
    )
    .instrument(span)
    .await
    .unwrap();
    assert_eq!(observed, Some("tx_commit_parent"));
}
