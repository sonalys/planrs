use std::sync::Arc;

use crate::{
    controller::{
        events::{AwarenessEvent, HubEvent, PublishedUpdate},
        ws_protocol::{WsClientMessage, WsSubscriptionMode},
        ws_session::{message_span, ws_event_span, ws_message_span},
    },
    ports::repository::{DocumentId, DocumentUpdate, UserId},
};

#[test]
fn websocket_message_spans_are_explicit_roots() {
    use std::sync::{Arc, Mutex};

    use tracing::subscriber::with_default;
    use tracing_subscriber::{
        Layer, layer::Context as LayerContext, layer::SubscriberExt, registry::LookupSpan,
    };

    #[derive(Clone, Default)]
    struct RecordedSpans(Arc<Mutex<Vec<(String, bool, bool)>>>);

    impl<S> Layer<S> for RecordedSpans
    where
        S: tracing::Subscriber + for<'a> LookupSpan<'a>,
    {
        fn on_new_span(
            &self,
            attrs: &tracing::span::Attributes<'_>,
            _id: &tracing::Id,
            _ctx: LayerContext<'_, S>,
        ) {
            self.0.lock().unwrap().push((
                attrs.metadata().name().to_string(),
                attrs.is_contextual(),
                attrs.parent().is_some(),
            ));
        }
    }

    let recorded = RecordedSpans::default();
    let subscriber = tracing_subscriber::registry().with(recorded.clone());
    crate::telemetry::enable_scoped_subscribers();
    with_default(subscriber, || {
        let session = tracing::info_span!("websocket.session");
        session.in_scope(|| {
            let _ = ws_message_span("session-id", None, "text", None, 4);
            let _ = ws_event_span(
                "session-id",
                None,
                &HubEvent::AccessChanged {
                    document_id: None,
                    relations: None,
                },
            );
        });
    });

    let spans = recorded.0.lock().unwrap();
    for name in ["ws.message", "ws.event"] {
        let (_, contextual, has_parent) = spans
            .iter()
            .find(|(span, _, _)| span == name)
            .unwrap_or_else(|| panic!("{name} span was not recorded"));
        assert!(!contextual, "{name} must not be contextual");
        assert!(!has_parent, "{name} must not have a parent id");
    }
}

#[test]
fn websocket_event_spans_skip_cheap_relay_events() {
    let document_id = DocumentId::new();
    let update = HubEvent::Update {
        document_id,
        mode: WsSubscriptionMode::Stream,
        event: Arc::new(PublishedUpdate::new(
            document_id,
            DocumentUpdate {
                id: 1,
                actor_id: UserId::new(),
                created_at: chrono::Utc::now(),
                update: Vec::new(),
                section_changes: Vec::new(),
                detected_notifications: Vec::new(),
                removed_recurring_task_ids: Vec::new(),
                recurring_tasks_changed: false,
                folder_access_change: crate::ports::repository::FolderAccessChange::None,
            },
        )),
    };
    assert!(ws_event_span("session-id", None, &update).is_none());
    assert!(
        ws_event_span(
            "session-id",
            None,
            &HubEvent::Awareness {
                document_id,
                event: AwarenessEvent::Request,
            },
        )
        .is_none()
    );
    assert!(
        ws_event_span(
            "session-id",
            None,
            &HubEvent::Resync {
                document_id,
                mode: WsSubscriptionMode::Stream,
            },
        )
        .is_some()
    );
    assert!(
        ws_event_span(
            "session-id",
            None,
            &HubEvent::AccessChanged {
                document_id: Some(document_id),
                relations: None,
            },
        )
        .is_some()
    );
    let document_id = DocumentId::new();
    assert!(WsClientMessage::AwarenessRequest { document_id }.is_awareness());
    assert!(
        !WsClientMessage::GetSection {
            document_id,
            section: "tree".to_string(),
        }
        .is_awareness()
    );
    assert!(
        message_span(
            "session-id",
            None,
            &WsClientMessage::AwarenessRequest { document_id },
            2
        )
        .is_none()
    );
    assert!(
        message_span(
            "session-id",
            None,
            &WsClientMessage::GetSection {
                document_id,
                section: "tree".to_string(),
            },
            2
        )
        .is_some()
    );
}
#[test]
fn websocket_message_spans_record_variant_kind_and_document_id() {
    use std::collections::BTreeMap;
    use std::sync::{Arc, Mutex};

    use tracing::field::{Field, Visit};
    use tracing::subscriber::with_default;
    use tracing_subscriber::{
        Layer, layer::Context as LayerContext, layer::SubscriberExt, registry::LookupSpan,
    };

    #[derive(Default)]
    struct FieldCollector(BTreeMap<String, String>);

    impl Visit for FieldCollector {
        fn record_str(&mut self, field: &Field, value: &str) {
            self.0.insert(field.name().to_string(), value.to_string());
        }

        fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
            self.0
                .insert(field.name().to_string(), format!("{value:?}"));
        }
    }

    #[derive(Clone, Default)]
    struct RecordedFields(Arc<Mutex<Vec<BTreeMap<String, String>>>>);

    impl<S> Layer<S> for RecordedFields
    where
        S: tracing::Subscriber + for<'a> LookupSpan<'a>,
    {
        fn on_new_span(
            &self,
            attrs: &tracing::span::Attributes<'_>,
            _id: &tracing::Id,
            _ctx: LayerContext<'_, S>,
        ) {
            if attrs.metadata().name() == "ws.message" {
                let mut collector = FieldCollector::default();
                attrs.record(&mut collector);
                self.0.lock().unwrap().push(collector.0);
            }
        }
    }

    let document_id = DocumentId::new();
    let recorded = RecordedFields::default();
    let subscriber = tracing_subscriber::registry().with(recorded.clone());
    crate::telemetry::enable_scoped_subscribers();
    with_default(subscriber, || {
        let _ = message_span(
            "session-id",
            None,
            &WsClientMessage::GetSection {
                document_id,
                section: "tree".to_string(),
            },
            12,
        );
        let _ = message_span(
            "session-id",
            None,
            &WsClientMessage::Unsubscribe {
                document_id,
                mode: WsSubscriptionMode::Stream,
            },
            8,
        );
    });

    let entries = recorded.0.lock().unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(
        entries[0].get("kind").map(String::as_str),
        Some("get_section")
    );
    assert!(
        entries[0]
            .get("document_id")
            .is_some_and(|value| value.contains(&document_id.to_string()))
    );
    assert_eq!(
        entries[1].get("kind").map(String::as_str),
        Some("unsubscribe")
    );
}
