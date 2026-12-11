//! Persistent background activity inspection, sandbox isolation, rate limits,
//! secret redaction, cooperative cancellation, and end-to-end Healthcheck
//! Monitor tests (`FR-PLUGIN-090`, `FR-PLUGIN-091`, `FR-PLUGIN-095`,
//! `FR-PLUGIN-098`, `NFR-PLUGIN-003`).

use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use planrs_automation::dsl::Type;
use planrs_plugins::{
    BackgroundExit, BackgroundHost, CallContext, EmittedTrigger, Grant, HttpFailure, HttpRequest,
    HttpResponse, Limits, LoadSpec, LoadStep, LogLine, Runtime, Transport, TransportLimits,
    TriggerSubscription, inspect,
};
use serde_json::{Map, json};
use tokio::sync::{Notify, watch};

use super::common::{
    FIXTURE_BACKGROUND, FakeTransport, HEALTHCHECK, MANIFEST_BG, component, https, spec,
    with_manifest,
};

#[derive(Default)]
struct RecordingHost {
    storage: Mutex<BTreeMap<String, Vec<u8>>>,
    logs: Mutex<Vec<LogLine>>,
    events: Mutex<Vec<EmittedTrigger>>,
    subscriptions: Mutex<Vec<TriggerSubscription>>,
    event_notify: Notify,
}

impl RecordingHost {
    fn events(&self) -> Vec<EmittedTrigger> {
        self.events.lock().unwrap().clone()
    }

    fn logs(&self) -> Vec<LogLine> {
        self.logs.lock().unwrap().clone()
    }

    fn storage_string(&self, key: &str) -> Option<String> {
        self.storage
            .lock()
            .unwrap()
            .get(key)
            .and_then(|bytes| String::from_utf8(bytes.clone()).ok())
    }

    async fn wait_for_events(&self, min_count: usize, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        loop {
            if self.events.lock().unwrap().len() >= min_count {
                return;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            assert!(
                !remaining.is_zero(),
                "timed out waiting for {min_count} events"
            );
            let _ = tokio::time::timeout(remaining, self.event_notify.notified()).await;
        }
    }
}

#[async_trait]
impl BackgroundHost for RecordingHost {
    async fn storage_get(&self, key: &str) -> Option<Vec<u8>> {
        self.storage.lock().unwrap().get(key).cloned()
    }

    async fn storage_set(&self, key: String, value: Vec<u8>, quota: u64) -> Result<(), (u64, u64)> {
        let mut storage = self.storage.lock().unwrap();
        let mut next = storage.clone();
        next.insert(key, value);
        let used: u64 = next.iter().map(|(k, v)| (k.len() + v.len()) as u64).sum();
        if used > quota {
            return Err((used, quota));
        }
        *storage = next;
        Ok(())
    }

    async fn storage_remove(&self, key: &str) {
        self.storage.lock().unwrap().remove(key);
    }

    async fn storage_keys(&self) -> Vec<String> {
        self.storage.lock().unwrap().keys().cloned().collect()
    }

    async fn log_line(&self, line: LogLine) {
        self.logs.lock().unwrap().push(line);
    }

    async fn emit_trigger(&self, event: EmittedTrigger) {
        self.events.lock().unwrap().push(event);
        self.event_notify.notify_waiters();
    }

    async fn subscriptions(&self) -> Vec<TriggerSubscription> {
        self.subscriptions.lock().unwrap().clone()
    }
}

struct SequenceTransport {
    statuses: Mutex<VecDeque<u16>>,
    fallback: u16,
    seen: Mutex<Vec<String>>,
}

impl SequenceTransport {
    fn new(statuses: impl IntoIterator<Item = u16>, fallback: u16) -> Self {
        Self {
            statuses: Mutex::new(statuses.into_iter().collect()),
            fallback,
            seen: Mutex::new(Vec::new()),
        }
    }
}

#[async_trait]
impl Transport for SequenceTransport {
    async fn send(
        &self,
        request: HttpRequest,
        _grant: &Grant,
        _limits: &TransportLimits,
    ) -> Result<HttpResponse, HttpFailure> {
        self.seen.lock().unwrap().push(request.url.to_string());
        let status = self
            .statuses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(self.fallback);
        Ok(HttpResponse {
            status,
            headers: Vec::new(),
            body: Vec::new(),
        })
    }
}

fn fixture_spec(mode: &str) -> LoadSpec {
    let mut settings = Map::new();
    settings.insert("mode".to_owned(), json!(mode));
    settings.insert("sleep_ms".to_owned(), json!(15));
    let mut load = spec(FIXTURE_BACKGROUND);
    load.settings = settings;
    load.limits = Limits {
        memory_mib: 16,
        call_timeout_ms: 400,
        request_timeout_ms: 250,
        requests_per_call: 2,
        storage_bytes: 512,
        background_allowed: true,
        background_requests_per_minute: 3,
        background_events_per_minute: 3,
    };
    load
}

// FR-PLUGIN-090, FR-PLUGIN-091, FR-PLUGIN-098
#[test]
fn healthcheck_and_fixture_background_inspect_with_typed_triggers_and_docs() {
    let hc = inspect(HEALTHCHECK).unwrap();
    assert!(hc.has_background);
    assert!(hc.manifest.has_background());
    assert_eq!(
        hc.manifest
            .effective_capabilities_for(!hc.functions.is_empty(), !hc.triggers.is_empty()),
        vec!["automations", "background", "triggers"]
    );
    let trigger_names: Vec<&str> = hc.triggers.iter().map(|t| t.name.as_str()).collect();
    assert_eq!(
        trigger_names,
        vec!["health_changed", "became_unhealthy", "became_healthy"]
    );
    let changed = &hc.triggers[0];
    assert!(changed.about.contains("unhealthy"));
    assert_eq!(changed.params.len(), 1);
    assert_eq!(changed.params[0].name, "target");
    assert_eq!(changed.params[0].ty, Type::Url);
    assert!(changed.params[0].about.contains("URL"));
    assert!(changed.fields.contains_key("healthy"));
    assert!(changed.fields.contains_key("status_code"));
    let Type::Record { fields } = &changed.payload else {
        panic!("expected record payload");
    };
    assert_eq!(fields.get("target"), Some(&Type::Url));
    assert_eq!(fields.get("healthy"), Some(&Type::Boolean));
    assert_eq!(fields.get("previous_healthy"), Some(&Type::Boolean));
    assert_eq!(fields.get("status_code"), Some(&Type::Integer));
    assert_eq!(fields.get("latency_ms"), Some(&Type::Integer));
    assert_eq!(fields.get("checked_at"), Some(&Type::Time));

    let check_now = hc
        .functions
        .iter()
        .find(|f| f.name == "check_now")
        .expect("check_now query");
    assert_eq!(check_now.params.len(), 1);
    assert_eq!(check_now.params[0].name, "target");
    assert_eq!(check_now.params[0].ty, Type::Url);

    let fb = inspect(FIXTURE_BACKGROUND).unwrap();
    assert!(fb.has_background);
    let fb_triggers: Vec<&str> = fb.triggers.iter().map(|t| t.name.as_str()).collect();
    assert_eq!(fb_triggers, vec!["pinged", "heartbeat"]);
    assert_eq!(
        fb.triggers[1].payload,
        Type::Record {
            fields: BTreeMap::new()
        }
    );
}

// FR-PLUGIN-090, FR-PLUGIN-091
#[test]
fn manifest_and_wit_background_mismatches_and_bad_shapes_are_refused() {
    // 1. Exporting `background` without `[sandbox.background]` in manifest -> refused.
    let bg_world = "package planrs-test:bad-bg@0.1.0;
        interface background { run: func() -> result<_, string>; }
        world plugin { include planrs:plugin/background-imports@0.1.0; export background; }";
    let no_bg_manifest = r#"
[plugin]
id = "planrs-test.bad-bg"
name = "Bad BG"
version = "0.1.0"
host = "planrs:plugin@0.1.0"
"#;
    let errs = inspect(&with_manifest(component(bg_world, &[]), no_bg_manifest)).unwrap_err();
    assert!(
        errs.iter().any(|e| e.contains("[sandbox.background]")),
        "{errs:?}"
    );

    // 2. Declaring `[sandbox.background]` without exporting `background.run` -> refused.
    let no_bg_world = "package planrs-test:missing-bg@0.1.0;
        interface queries { ping: func() -> s64; }
        world plugin { include planrs:plugin/imports@0.1.0; export queries; }";
    let errs = inspect(&with_manifest(component(no_bg_world, &[]), MANIFEST_BG)).unwrap_err();
    assert!(
        errs.iter().any(|e| e.contains("exports no `background`")),
        "{errs:?}"
    );

    // 3. Exporting `background` with extra functions -> refused (strictly single `run`).
    let extra_fn_world = "package planrs-test:extra-bg@0.1.0;
        interface background {
            run: func() -> result<_, string>;
            second: func() -> result<_, string>;
        }
        world plugin { include planrs:plugin/background-imports@0.1.0; export background; }";
    let errs = inspect(&with_manifest(component(extra_fn_world, &[]), MANIFEST_BG)).unwrap_err();
    assert!(
        errs.iter().any(|e| e.contains("must export only `run")),
        "{errs:?}"
    );

    // 4. Trigger with non-record trailing payload or return value -> refused.
    let bad_trigger_world = "package planrs-test:bad-trig@0.1.0;
        interface triggers {
            wrong-payload: func(target: string, x: s64);
            wrong-return: func() -> s64;
        }
        interface background { run: func() -> result<_, string>; }
        world plugin {
            include planrs:plugin/background-imports@0.1.0;
            import triggers;
            export background;
        }";
    let errs = inspect(&with_manifest(
        component(bad_trigger_world, &[]),
        MANIFEST_BG,
    ))
    .unwrap_err();
    let joined = errs.join("\n");
    assert!(joined.contains("record"), "{joined}");
    assert!(joined.contains("return"), "{joined}");
}

// FR-PLUGIN-095, NFR-PLUGIN-003
#[tokio::test]
async fn background_normal_loop_emits_typed_triggers_writes_storage_and_stops_cleanly() {
    let runtime = Runtime::new().unwrap();
    let loaded = runtime.load(fixture_spec("normal")).await.unwrap();
    let host = Arc::new(RecordingHost::default());
    let transport = Arc::new(FakeTransport::new(200, "{}"));
    let (stop_tx, stop_rx) = watch::channel(false);

    let run = tokio::spawn({
        let host = Arc::clone(&host);
        async move {
            loaded
                .run_background(transport, host, stop_rx, Duration::from_millis(10))
                .await
        }
    });

    host.wait_for_events(2, Duration::from_secs(3)).await;
    let _ = stop_tx.send(true);
    let exit = tokio::time::timeout(Duration::from_secs(3), run)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(exit, BackgroundExit::Stopped);

    let events = host.events();
    assert_eq!(events[0].trigger, "pinged");
    assert_eq!(events[0].payload["seq"], json!(1));
    assert_eq!(events[0].payload["note"], json!("tick-1"));
    assert_eq!(events[0].payload["healthy"], json!(true));
    assert_eq!(events[1].trigger, "heartbeat");
    assert_eq!(events[1].payload, json!({}));
    assert!(host.storage_string("seq").is_some());
    assert!(
        host.logs()
            .iter()
            .any(|l| l.message.contains("background tick 1"))
    );
}

// FR-PLUGIN-095: queries must not call `background.*` or `triggers.*`.
#[tokio::test]
async fn calling_background_or_triggers_from_a_query_traps_cleanly() {
    let runtime = Runtime::new().unwrap();
    let loaded = runtime.load(fixture_spec("normal")).await.unwrap();
    let transport = Arc::new(FakeTransport::new(200, "{}"));

    let sleep_outcome = loaded
        .call(
            "try_sleep",
            vec![],
            CallContext {
                storage: BTreeMap::new(),
                transport: transport.clone(),
            },
        )
        .await;
    assert!(sleep_outcome.answer.is_err(), "{sleep_outcome:?}");

    let emit_outcome = loaded
        .call(
            "try_emit",
            vec![],
            CallContext {
                storage: BTreeMap::new(),
                transport: transport.clone(),
            },
        )
        .await;
    assert!(emit_outcome.answer.is_err(), "{emit_outcome:?}");

    let subs_outcome = loaded
        .call(
            "try_subscriptions",
            vec![],
            CallContext {
                storage: BTreeMap::new(),
                transport,
            },
        )
        .await;
    assert!(subs_outcome.answer.is_err(), "{subs_outcome:?}");
}

// FR-PLUGIN-095, NFR-PLUGIN-003
#[tokio::test]
async fn background_sandbox_enforces_cpu_timeout_memory_rate_limits_quota_floor_and_redaction() {
    let runtime = Runtime::new().unwrap();
    let transport = Arc::new(FakeTransport::new(200, "{}"));

    // 1. Runaway CPU loop traps within call_timeout_ms (400ms).
    let loaded = runtime.load(fixture_spec("runaway")).await.unwrap();
    let host = Arc::new(RecordingHost::default());
    let (_tx, rx) = watch::channel(false);
    let started = Instant::now();
    let exit = loaded
        .run_background(transport.clone(), host, rx, Duration::from_millis(10))
        .await;
    assert!(matches!(exit, BackgroundExit::Failed(_)), "{exit:?}");
    assert!(started.elapsed() < Duration::from_secs(3));

    // 2. Memory hog traps under memory_mib = 16.
    let loaded = runtime.load(fixture_spec("memory_hog")).await.unwrap();
    let host = Arc::new(RecordingHost::default());
    let (_tx, rx) = watch::channel(false);
    let exit = loaded
        .run_background(transport.clone(), host, rx, Duration::from_millis(10))
        .await;
    assert!(
        matches!(exit, BackgroundExit::Failed(ref msg) if msg.contains("memory")),
        "{exit:?}"
    );

    // 3. Rolling HTTP request rate limit (3/min).
    let loaded = runtime.load(fixture_spec("flood_http")).await.unwrap();
    let host = Arc::new(RecordingHost::default());
    let (_tx, rx) = watch::channel(false);
    let exit = loaded
        .run_background(
            transport.clone(),
            host.clone(),
            rx,
            Duration::from_millis(10),
        )
        .await;
    assert_eq!(exit, BackgroundExit::Completed);
    assert_eq!(
        host.storage_string("http_results").as_deref(),
        Some("200,200,200,too_many_requests,too_many_requests,too_many_requests")
    );

    // 4. Rolling trigger event rate limit (3/min).
    let loaded = runtime.load(fixture_spec("flood_events")).await.unwrap();
    let host = Arc::new(RecordingHost::default());
    let (_tx, rx) = watch::channel(false);
    let exit = loaded
        .run_background(
            transport.clone(),
            host.clone(),
            rx,
            Duration::from_millis(10),
        )
        .await;
    assert_eq!(exit, BackgroundExit::Completed);
    assert_eq!(host.events().len(), 3);
    assert!(
        host.logs()
            .iter()
            .any(|l| l.message.contains("events per minute")),
        "{:?}",
        host.logs()
    );

    // 5. Oversized trigger payload (> 64 KiB JSON) is dropped with warning.
    let loaded = runtime.load(fixture_spec("oversized_event")).await.unwrap();
    let host = Arc::new(RecordingHost::default());
    let (_tx, rx) = watch::channel(false);
    let exit = loaded
        .run_background(
            transport.clone(),
            host.clone(),
            rx,
            Duration::from_millis(10),
        )
        .await;
    assert_eq!(exit, BackgroundExit::Completed);
    assert!(host.events().is_empty());
    assert!(
        host.logs()
            .iter()
            .any(|l| l.message.contains("Dropped trigger `pinged`")),
        "{:?}",
        host.logs()
    );

    // 6. Live storage quota enforcement (512 bytes).
    let loaded = runtime.load(fixture_spec("storage_quota")).await.unwrap();
    let host = Arc::new(RecordingHost::default());
    let (_tx, rx) = watch::channel(false);
    let exit = loaded
        .run_background(
            transport.clone(),
            host.clone(),
            rx,
            Duration::from_millis(10),
        )
        .await;
    assert_eq!(exit, BackgroundExit::Completed);
    assert!(
        host.storage_string("quota_result")
            .is_some_and(|v| v.starts_with("quota:")),
        "{:?}",
        host.storage_string("quota_result")
    );

    // 7. Secret redaction across log.log, stdout, stderr, and returned Err.
    let mut secret_spec = fixture_spec("log_secret");
    secret_spec
        .secrets
        .insert("secret".to_owned(), "SUPER-SECRET-TOKEN-999".to_owned());
    let loaded = runtime.load(secret_spec).await.unwrap();
    let host = Arc::new(RecordingHost::default());
    let (_tx, rx) = watch::channel(false);
    let exit = loaded
        .run_background(
            transport.clone(),
            host.clone(),
            rx,
            Duration::from_millis(10),
        )
        .await;
    let BackgroundExit::Failed(err) = exit else {
        panic!("expected failure, got {exit:?}");
    };
    assert!(!err.contains("SUPER-SECRET-TOKEN-999"), "{err}");
    assert!(err.contains("[secret]"), "{err}");
    for line in host.logs() {
        assert!(
            !line.message.contains("SUPER-SECRET-TOKEN-999"),
            "secret leaked in log: {}",
            line.message
        );
    }

    // 8. Minimum sleep floor clamps sleep(0) so busy loops cannot spin.
    let loaded = runtime.load(fixture_spec("zero_sleep")).await.unwrap();
    let host = Arc::new(RecordingHost::default());
    let (_tx, rx) = watch::channel(false);
    let started = Instant::now();
    let exit = loaded
        .run_background(transport, host.clone(), rx, Duration::from_millis(40))
        .await;
    assert_eq!(exit, BackgroundExit::Completed);
    assert_eq!(host.storage_string("zero_sleeps").as_deref(), Some("3"));
    assert!(
        started.elapsed() >= Duration::from_millis(100),
        "zero sleep was not clamped to floor: {:?}",
        started.elapsed()
    );
}

// FR-PLUGIN-035, FR-PLUGIN-048, FR-PLUGIN-098, FR-PLUGIN-099: Healthcheck
// Monitor plugin validates comma-separated expected status codes before saving,
// dynamically monitors subscribed targets using wildcard grants, emits
// parameterized transitions with canonical `inputs_json`, and supports queries.
#[tokio::test]
async fn healthcheck_monitor_plugin_detects_unhealthy_and_recovery_transitions() {
    let runtime = Runtime::new().unwrap();
    let inspected = inspect(HEALTHCHECK).unwrap();
    assert!(inspected.has_validation);
    assert!(inspected.manifest.setting("extra_targets").is_none());

    // Plugin-defined settings validation accepts comma-separated codes and rejects invalid inputs (FR-PLUGIN-035).
    let valid_check = |raw: &str| {
        let mut s = Map::new();
        s.insert("expected_status".to_owned(), json!(raw));
        runtime.validate_settings(HEALTHCHECK.to_vec(), s, BTreeMap::new(), Limits::default())
    };
    assert!(valid_check("200").await.unwrap().is_empty());
    assert!(valid_check("200, 204,201").await.unwrap().is_empty());
    for bad in [
        "",
        "200,",
        ",200",
        "200,,204",
        "abc",
        "99",
        "600",
        "200, nope",
    ] {
        let problems = valid_check(bad).await.unwrap();
        assert_eq!(
            problems.len(),
            1,
            "expected 1 problem for {bad:?}, got {problems:?}"
        );
        assert_eq!(problems[0].key, "expected_status");
    }

    // Loading with invalid comma-separated status codes fails at LoadStep::Settings (FR-PLUGIN-035, FR-PLUGIN-021).
    let mut invalid_settings = Map::new();
    invalid_settings.insert("expected_status".to_owned(), json!("200, invalid"));
    let load_err = runtime
        .load(LoadSpec {
            installation_id: "hc-bad".to_owned(),
            revision: 1,
            bytes: HEALTHCHECK.into(),
            sha256: None,
            settings: invalid_settings,
            secrets: BTreeMap::new(),
            grants: vec![https("*")],
            limits: Limits::default(),
        })
        .await
        .unwrap_err();
    assert_eq!(load_err.step, LoadStep::Settings);
    assert!(load_err.message.contains("expected_status"), "{load_err:?}");

    let mut settings = Map::new();
    settings.insert("interval_seconds".to_owned(), json!(5));
    settings.insert("failure_threshold".to_owned(), json!(2));
    settings.insert("expected_status".to_owned(), json!("200, 204"));

    let loaded = runtime
        .load(LoadSpec {
            installation_id: "hc-1".to_owned(),
            revision: 1,
            bytes: HEALTHCHECK.into(),
            sha256: None,
            settings,
            secrets: BTreeMap::new(),
            grants: vec![https("*.example.com")],
            limits: Limits {
                background_allowed: true,
                background_requests_per_minute: 60,
                background_events_per_minute: 60,
                ..Limits::default()
            },
        })
        .await
        .unwrap();

    // Fast settings with failure_threshold=1 and multiple healthy codes ("200, 204").
    let mut fast_settings = Map::new();
    fast_settings.insert("interval_seconds".to_owned(), json!(5));
    fast_settings.insert("failure_threshold".to_owned(), json!(1));
    fast_settings.insert("expected_status".to_owned(), json!("200, 204"));

    let fast_loaded = runtime
        .load(LoadSpec {
            installation_id: "hc-fast".to_owned(),
            revision: 1,
            bytes: HEALTHCHECK.into(),
            sha256: None,
            settings: fast_settings,
            secrets: BTreeMap::new(),
            grants: vec![https("*")],
            limits: Limits {
                background_allowed: true,
                background_requests_per_minute: 60,
                background_events_per_minute: 60,
                ..Limits::default()
            },
        })
        .await
        .unwrap();

    let host = Arc::new(RecordingHost::default());
    host.subscriptions
        .lock()
        .unwrap()
        .push(TriggerSubscription {
            trigger: "health_changed".to_owned(),
            inputs_json: r#"{"target":"https://status.example.com/health"}"#.to_owned(),
        });

    // Run 1: endpoint returns 503 -> immediately transitions healthy -> unhealthy.
    let (stop1_tx, stop1_rx) = watch::channel(false);
    let transport_down = Arc::new(SequenceTransport::new([503], 503));
    let fast_loaded = Arc::new(fast_loaded);

    let task1 = tokio::spawn({
        let loaded = Arc::clone(&fast_loaded);
        let host = Arc::clone(&host);
        async move {
            loaded
                .run_background(transport_down, host, stop1_rx, Duration::from_millis(10))
                .await
        }
    });
    host.wait_for_events(2, Duration::from_secs(3)).await;
    let _ = stop1_tx.send(true);
    assert_eq!(task1.await.unwrap(), BackgroundExit::Stopped);

    let events_after_down = host.events();
    assert_eq!(events_after_down.len(), 2);
    assert_eq!(events_after_down[0].trigger, "health_changed");
    assert_eq!(
        events_after_down[0].inputs_json,
        r#"{"target":"https://status.example.com/health"}"#
    );
    assert_eq!(events_after_down[0].payload["healthy"], json!(false));
    assert_eq!(
        events_after_down[0].payload["previous_healthy"],
        json!(true)
    );
    assert_eq!(events_after_down[0].payload["status_code"], json!(503));
    assert_eq!(
        events_after_down[0].payload["target"],
        json!("https://status.example.com/health")
    );
    assert_eq!(events_after_down[1].trigger, "became_unhealthy");
    assert_eq!(
        events_after_down[1].inputs_json,
        r#"{"target":"https://status.example.com/health"}"#
    );

    // Verify `queries.latest()` reads persisted unhealthy state from storage.
    let persisted_storage = host.storage.lock().unwrap().clone();
    let latest = fast_loaded
        .call(
            "latest",
            vec![],
            CallContext {
                storage: persisted_storage.clone(),
                transport: Arc::new(FakeTransport::new(200, "")),
            },
        )
        .await;
    let list = latest.answer.unwrap();
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["healthy"], json!(false));
    assert_eq!(list[0]["status_code"], json!(503));

    // Run 2 (same persisted storage!): endpoint recovers with 204 (second comma-separated code) -> emits recovery triggers!
    let (stop2_tx, stop2_rx) = watch::channel(false);
    let transport_up = Arc::new(SequenceTransport::new([204], 204));
    let task2 = tokio::spawn({
        let loaded = Arc::clone(&fast_loaded);
        let host = Arc::clone(&host);
        async move {
            loaded
                .run_background(transport_up, host, stop2_rx, Duration::from_millis(10))
                .await
        }
    });
    host.wait_for_events(4, Duration::from_secs(3)).await;
    let _ = stop2_tx.send(true);
    assert_eq!(task2.await.unwrap(), BackgroundExit::Stopped);

    let all_events = host.events();
    assert_eq!(all_events.len(), 4);
    assert_eq!(all_events[2].trigger, "health_changed");
    assert_eq!(all_events[2].payload["healthy"], json!(true));
    assert_eq!(all_events[2].payload["previous_healthy"], json!(false));
    assert_eq!(all_events[2].payload["status_code"], json!(204));
    assert_eq!(all_events[3].trigger, "became_healthy");

    // Also verify `queries.check_now` accepts both 200 and 204 and rejects 503 with full expected list.
    let check = loaded
        .call(
            "check_now",
            vec![json!("https://status.example.com/health")],
            CallContext {
                storage: BTreeMap::new(),
                transport: Arc::new(FakeTransport::new(204, "")),
            },
        )
        .await;
    let checked = check.answer.unwrap();
    assert_eq!(checked["healthy"], json!(true));
    assert_eq!(checked["status_code"], json!(204));

    let check_bad = loaded
        .call(
            "check_now",
            vec![json!("https://status.example.com/health")],
            CallContext {
                storage: BTreeMap::new(),
                transport: Arc::new(FakeTransport::new(503, "")),
            },
        )
        .await;
    let bad_checked = check_bad.answer.unwrap();
    assert_eq!(bad_checked["healthy"], json!(false));
    assert_eq!(
        bad_checked["error"],
        json!("Expected HTTP 200, 204, got HTTP 503")
    );
}

// FR-PLUGIN-103: Background outbound HTTP uses `request_timeout_ms` rather than `call_timeout_ms`.
#[tokio::test]
async fn background_http_uses_request_timeout_ms() {
    struct CaptureBgTimeoutTransport {
        seen_timeout: Mutex<Option<Duration>>,
        notify: Notify,
    }

    #[async_trait]
    impl Transport for CaptureBgTimeoutTransport {
        async fn send(
            &self,
            _request: HttpRequest,
            _grant: &Grant,
            limits: &TransportLimits,
        ) -> Result<HttpResponse, HttpFailure> {
            *self.seen_timeout.lock().unwrap() = Some(limits.timeout);
            self.notify.notify_waiters();
            Ok(HttpResponse {
                status: 200,
                headers: Vec::new(),
                body: b"ok".to_vec(),
            })
        }
    }

    let runtime = Runtime::new().unwrap();
    let mut settings = Map::new();
    settings.insert("interval_seconds".to_owned(), json!(5));
    settings.insert("failure_threshold".to_owned(), json!(1));
    settings.insert("expected_status".to_owned(), json!("200"));
    let loaded = Arc::new(
        runtime
            .load(LoadSpec {
                installation_id: "hc-bg-timeout".to_owned(),
                revision: 1,
                bytes: HEALTHCHECK.into(),
                sha256: None,
                settings,
                secrets: BTreeMap::new(),
                grants: vec![https("*.example.com")],
                limits: Limits {
                    call_timeout_ms: 15_000,
                    request_timeout_ms: 420,
                    background_allowed: true,
                    background_requests_per_minute: 60,
                    background_events_per_minute: 60,
                    ..Limits::default()
                },
            })
            .await
            .unwrap(),
    );
    let host = Arc::new(RecordingHost::default());
    *host.subscriptions.lock().unwrap() = vec![TriggerSubscription {
        trigger: "became_healthy".to_owned(),
        inputs_json: json!(["https://bg.example.com/ping"]).to_string(),
    }];
    let transport = Arc::new(CaptureBgTimeoutTransport {
        seen_timeout: Mutex::new(None),
        notify: Notify::new(),
    });
    let (stop_tx, stop_rx) = watch::channel(false);
    let task = tokio::spawn({
        let loaded = Arc::clone(&loaded);
        let transport = Arc::clone(&transport);
        let host = Arc::clone(&host);
        async move {
            loaded
                .run_background(transport, host, stop_rx, Duration::from_millis(10))
                .await
        }
    });
    tokio::time::timeout(Duration::from_secs(3), transport.notify.notified())
        .await
        .expect("expected background HTTP probe");
    let _ = stop_tx.send(true);
    assert_eq!(task.await.unwrap(), BackgroundExit::Stopped);
    assert_eq!(
        *transport.seen_timeout.lock().unwrap(),
        Some(Duration::from_millis(420))
    );
}
