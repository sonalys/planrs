//! Loading and calling plugins in the sandbox (FR-PLUGIN-021, FR-PLUGIN-034,
//! FR-PLUGIN-045, FR-PLUGIN-046, FR-PLUGIN-050–055, FR-PLUGIN-061,
//! NFR-PLUGIN-001). No test reaches the internet: requests go to a fake
//! transport.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use planrs_plugins::manifest::SandboxRequest;
use planrs_plugins::{
    CallContext, CallOutcome, Grant, HttpFailure, HttpRequest, HttpResponse, Limits, LoadError,
    LoadSpec, LoadStep, Loaded, LogLevel, LogSource, Runtime, Transport, TransportLimits,
    sha256_hex,
};
use serde_json::{Value, json};

use super::common::{
    FIXTURE, FakeTransport, MANIFEST, WEATHER, context, fixture, https, messages, quiet, spec,
    with_manifest,
};

async fn call(loaded: &Loaded, function: &str, args: Vec<Value>) -> CallOutcome {
    loaded.call(function, args, quiet()).await
}

/// An Open-Meteo answer for the current weather.
const OPEN_METEO_CURRENT: &str = r#"{
    "latitude": 52.52, "longitude": 13.41,
    "current": {
        "time": 1733313600, "interval": 900,
        "temperature_2m": 3.2, "apparent_temperature": 0.5,
        "relative_humidity_2m": 81, "precipitation": 0.4,
        "weather_code": 61, "wind_speed_10m": 12.3, "is_day": 1
    }
}"#;

// FR-PLUGIN-050, FR-PLUGIN-071
#[tokio::test]
async fn the_weather_plugin_answers_a_typed_object() {
    let runtime = Runtime::new().unwrap();
    let loaded = runtime
        .load(LoadSpec {
            grants: vec![https("api.open-meteo.com")],
            ..spec(WEATHER)
        })
        .await
        .unwrap();
    let transport = Arc::new(FakeTransport::new(200, OPEN_METEO_CURRENT));
    let outcome = loaded
        .call(
            "current",
            vec![json!({ "lat": 52.52, "lng": 13.41 })],
            context(transport.clone()),
        )
        .await;
    assert_eq!(
        outcome.answer.unwrap(),
        json!({
            "temperature": 3.2,
            "feels_like": 0.5,
            "humidity": 81,
            "precipitation": 0.4,
            "wind_speed": 12.3,
            "code": 61,
            "summary": "Light rain",
            "icon": "🌦️",
            "is_day": true,
            "observed_at": 1_733_313_600_000_i64,
        })
    );
    assert_eq!(outcome.requests, 1);
    let requests = transport.requests();
    let url = requests[0].url.as_str();
    assert!(
        url.starts_with(
            "https://api.open-meteo.com/v1/forecast?latitude=52.5200&longitude=13.4100"
        ),
        "{url}"
    );
    assert!(
        messages(&outcome.logs)
            .iter()
            .any(|line| line.starts_with("Asked Open-Meteo for the current"))
    );
    // It kept the answer in its store, for its `cache_minutes`.
    assert_eq!(outcome.storage.unwrap().len(), 1);

    // Its own errors fail the call with their text.
    let outcome = loaded
        .call(
            "forecast",
            vec![json!({ "lat": 1.0, "lng": 2.0 }), json!(17)],
            quiet(),
        )
        .await;
    assert_eq!(
        outcome.answer.unwrap_err(),
        "A forecast is 1 to 16 days, not 17."
    );
}

// FR-PLUGIN-088
#[tokio::test]
async fn the_weather_plugin_resolves_a_place_name_to_coordinates() {
    const OPEN_METEO_GEOCODING: &str = r#"{
        "results": [
            { "name": "Berlin", "latitude": 52.52437, "longitude": 13.41053 }
        ]
    }"#;
    let runtime = Runtime::new().unwrap();
    let loaded = runtime
        .load(LoadSpec {
            grants: vec![https("geocoding-api.open-meteo.com")],
            ..spec(WEATHER)
        })
        .await
        .unwrap();

    // Blank names fail before making any network request.
    let blank = loaded.call("location", vec![json!("   ")], quiet()).await;
    assert_eq!(blank.answer.unwrap_err(), "Enter a place name to look up.");
    assert_eq!(blank.requests, 0);

    // Valid place name queries Open-Meteo geocoding, returns a typed `place`, and caches it.
    let transport = Arc::new(FakeTransport::new(200, OPEN_METEO_GEOCODING));
    let outcome = loaded
        .call(
            "location",
            vec![json!("Berlin")],
            context(transport.clone()),
        )
        .await;
    assert_eq!(
        outcome.answer.unwrap(),
        json!({ "lat": 52.52437, "lng": 13.41053 })
    );
    assert_eq!(outcome.requests, 1);
    let requests = transport.requests();
    let url = requests[0].url.as_str();
    assert_eq!(
        url,
        "https://geocoding-api.open-meteo.com/v1/search?name=Berlin&count=1&format=json"
    );
    let stored = outcome.storage.unwrap();
    assert_eq!(stored.len(), 1);

    // A second call with the cached storage hits cache without another HTTP request.
    let mut cached_ctx = context(transport.clone());
    cached_ctx.storage = stored;
    let cached = loaded
        .call("location", vec![json!("berlin")], cached_ctx)
        .await;
    assert_eq!(
        cached.answer.unwrap(),
        json!({ "lat": 52.52437, "lng": 13.41053 })
    );
    assert_eq!(cached.requests, 0);

    // Unmatched place names return a clear error.
    let empty_transport = Arc::new(FakeTransport::new(200, "{}"));
    let missing = loaded
        .call(
            "location",
            vec![json!("AtlantisNowhere")],
            context(empty_transport),
        )
        .await;
    assert_eq!(
        missing.answer.unwrap_err(),
        "No place matched \"AtlantisNowhere\"."
    );
}

fn everything() -> Value {
    json!({
        "yes": true,
        "tiny": -128, "small": -32768, "medium": -2_147_483_648_i64, "large": i64::MIN,
        "utiny": 255, "usmall": 65535, "umedium": 4_294_967_295_u64, "ularge": i64::MAX,
        "ratio": 0.5, "number": -1.25,
        "letter": "ß",
        "text": "plain text",
        "numbers": [1, 2, 3],
        "nested": { "label": "inner", "tags": ["a", "b"] },
        "maybe": null,
        "feeling": "very-happy",
        "data": { "any": ["json", 1, true, null] },
        "when": 1_733_313_600_000_i64,
        "spot": { "lat": -33.86, "lng": 151.21 },
        "kebab_case_field": "snake in automations",
    })
}

// FR-PLUGIN-071
#[tokio::test]
async fn every_type_round_trips_through_a_call() {
    let runtime = Runtime::new().unwrap();
    let loaded = fixture(&runtime, Limits::default()).await;
    let outcome = call(&loaded, "echo", vec![everything()]).await;
    assert_eq!(outcome.answer.unwrap(), everything());

    let mut with_maybe = everything();
    with_maybe["maybe"] = json!("now there");
    assert_eq!(
        call(&loaded, "echo", vec![with_maybe.clone()])
            .await
            .answer
            .unwrap(),
        with_maybe
    );
    assert_eq!(
        call(&loaded, "parse", vec![json!([1, { "two": 2 }])])
            .await
            .answer
            .unwrap(),
        json!([1, { "two": 2 }])
    );
    assert_eq!(
        call(&loaded, "maybe", vec![json!(true)])
            .await
            .answer
            .unwrap(),
        json!(42)
    );
    assert_eq!(
        call(&loaded, "maybe", vec![json!(false)])
            .await
            .answer
            .unwrap(),
        Value::Null
    );
    assert_eq!(
        call(&loaded, "shout", vec![json!("hi")])
            .await
            .answer
            .unwrap(),
        Value::Null
    );
}

// FR-PLUGIN-071, NFR-PLUGIN-001
#[tokio::test]
async fn arguments_that_do_not_fit_fail_the_call_naming_them() {
    let runtime = Runtime::new().unwrap();
    let loaded = fixture(&runtime, Limits::default()).await;
    let failure = |change: fn(&mut Value)| {
        let mut value = everything();
        change(&mut value);
        let loaded = &loaded;
        async move { call(loaded, "echo", vec![value]).await.answer.unwrap_err() }
    };
    assert_eq!(
        failure(|value| value["tiny"] = json!(300)).await,
        "`value.tiny` must be a whole number from -128 to 127."
    );
    assert_eq!(
        failure(|value| value["utiny"] = json!(-1)).await,
        "`value.utiny` must be a whole number from 0 to 255."
    );
    assert_eq!(
        failure(|value| value["feeling"] = json!("angry")).await,
        "`value.feeling` must be one of: calm, very-happy."
    );
    assert_eq!(
        failure(|value| value["letter"] = json!("ab")).await,
        "`value.letter` must be one character."
    );
    assert_eq!(
        failure(|value| value["numbers"] = json!([1, "two"])).await,
        "`value.numbers[1]` must be a whole number from -9223372036854775808 to 9223372036854775807."
    );
    assert_eq!(
        failure(|value| {
            value.as_object_mut().unwrap().remove("yes");
        })
        .await,
        "`value.yes` is missing."
    );
    assert_eq!(
        failure(|value| value["spot"] = json!({ "lat": 1 })).await,
        "`value.spot.lng` is missing."
    );
    assert_eq!(
        call(&loaded, "echo", vec![]).await.answer.unwrap_err(),
        "The function takes 1 arguments, not 0."
    );
    assert_eq!(
        call(&loaded, "nothing_here", vec![])
            .await
            .answer
            .unwrap_err(),
        "The plugin has no function `nothing_here`."
    );
}

// FR-PLUGIN-015, FR-PLUGIN-021
#[tokio::test]
async fn a_plugin_reads_each_setting_by_its_kind_with_defaults() {
    let runtime = Runtime::new().unwrap();
    let loaded = runtime
        .load(LoadSpec {
            settings: json!({ "ratio": 0.5, "tags": ["a", "b"], "base": "https://example.com/x" })
                .as_object()
                .unwrap()
                .clone(),
            secrets: BTreeMap::from([("token".to_owned(), "s3cret-token".to_owned())]),
            ..spec(FIXTURE)
        })
        .await
        .unwrap();
    for (key, expected) in [
        ("greeting", json!("hello")),
        ("level", json!("integer 3")),
        ("ratio", json!("number 0.5")),
        ("loud", json!("boolean false")),
        ("mode", json!("fast")),
        ("tags", json!("texts a,b")),
        ("base", json!("https://example.com/x")),
        ("token", json!("s3cret-token")),
        ("nope", Value::Null),
    ] {
        assert_eq!(
            call(&loaded, "setting", vec![json!(key)])
                .await
                .answer
                .unwrap(),
            expected,
            "{key}"
        );
    }
}

// FR-PLUGIN-021
#[tokio::test]
async fn an_installation_that_cannot_load_says_at_which_step() {
    let runtime = Runtime::new().unwrap();
    let step = |spec: LoadSpec| {
        let runtime = &runtime;
        async move { runtime.load(spec).await.unwrap_err() }
    };
    let changed = step(LoadSpec {
        sha256: Some(sha256_hex(b"another file")),
        ..spec(FIXTURE)
    })
    .await;
    assert_eq!(changed.step, LoadStep::File);

    assert_eq!(step(spec(b"not a plugin")).await.step, LoadStep::Manifest);

    let settings = step(LoadSpec {
        settings: json!({ "level": 9 }).as_object().unwrap().clone(),
        ..spec(FIXTURE)
    })
    .await;
    assert_eq!(settings.step, LoadStep::Settings);
    assert!(settings.message.contains("`level`"), "{}", settings.message);

    let secrets = step(LoadSpec {
        secrets: BTreeMap::from([("unknown".to_owned(), "a-secret-value".to_owned())]),
        ..spec(FIXTURE)
    })
    .await;
    assert_eq!(secrets.step, LoadStep::Secrets);
    assert!(!secrets.message.contains("a-secret-value"));

    // The right digest loads.
    runtime
        .load(LoadSpec {
            sha256: Some(sha256_hex(FIXTURE)),
            ..spec(FIXTURE)
        })
        .await
        .unwrap();
}

// FR-PLUGIN-050
#[tokio::test]
async fn each_call_runs_in_a_new_instance() {
    let runtime = Runtime::new().unwrap();
    let loaded = fixture(&runtime, Limits::default()).await;
    for _ in 0..3 {
        assert_eq!(
            call(&loaded, "calls", vec![]).await.answer.unwrap(),
            json!(1)
        );
    }
}

// FR-PLUGIN-053, NFR-PLUGIN-001
#[tokio::test]
async fn a_call_that_runs_past_its_time_is_stopped_and_the_plugin_still_works() {
    let runtime = Runtime::new().unwrap();
    let loaded = fixture(
        &runtime,
        Limits {
            call_timeout_ms: 200,
            ..Limits::default()
        },
    )
    .await;
    let started = Instant::now();
    let outcome = call(&loaded, "spin", vec![]).await;
    assert_eq!(
        outcome.answer.unwrap_err(),
        "The call took longer than its limit of 200 ms."
    );
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "{:?}",
        started.elapsed()
    );
    assert!(
        outcome
            .logs
            .iter()
            .any(|line| line.source == LogSource::Host
                && line.level == LogLevel::Error
                && line.message.contains("200 ms"))
    );
    assert_eq!(
        call(&loaded, "maybe", vec![json!(true)])
            .await
            .answer
            .unwrap(),
        json!(42)
    );
}

// FR-PLUGIN-052, NFR-PLUGIN-001
#[tokio::test]
async fn a_call_that_uses_more_memory_than_its_limit_fails() {
    let runtime = Runtime::new().unwrap();
    let loaded = fixture(
        &runtime,
        Limits {
            memory_mib: 16,
            ..Limits::default()
        },
    )
    .await;
    assert_eq!(
        call(&loaded, "hog", vec![json!(64)])
            .await
            .answer
            .unwrap_err(),
        "The call used more memory than its limit of 16 MiB."
    );
    assert_eq!(
        call(&loaded, "hog", vec![json!(2)]).await.answer.unwrap(),
        json!(3)
    );
}

/// How many of what a plugin written as text creates.
#[derive(Clone, Copy, Default)]
struct Creates {
    /// Instances of its one core module.
    instances: usize,
    /// Memories of the module, of `pages` pages (64 KiB) each.
    memories: usize,
    pages: u32,
    /// Tables of the module, of `elements` elements each.
    tables: usize,
    elements: u32,
}

/// A plugin, written as text, that creates `what`; its query `one`
/// answers 1.
fn instances_plugin(what: Creates) -> Vec<u8> {
    let memories = format!("(memory {})", what.pages).repeat(what.memories);
    let tables = format!("(table {} funcref)", what.elements).repeat(what.tables);
    let instances = (0..what.instances.max(1)).fold(String::new(), |mut text, n| {
        let _ = write!(text, "(core instance $i{n} (instantiate $m))");
        text
    });
    let text = format!(
        r#"(component
            (core module $m {memories} {tables}
                (func (export "one") (result i64) i64.const 1))
            {instances}
            (func $one (result s64) (canon lift (core func $i0 "one")))
            (instance $queries (export "one" (func $one)))
            (export "planrs-test:limits/queries@0.1.0" (instance $queries)))"#
    );
    with_manifest(wat::parse_str(text).unwrap(), MANIFEST)
}

/// Loads `plugin` with a memory limit of 16 MiB.
async fn load_within_16_mib(runtime: &Runtime, plugin: &[u8]) -> Result<Loaded, LoadError> {
    runtime
        .load(LoadSpec {
            limits: Limits {
                memory_mib: 16,
                ..Limits::default()
            },
            ..spec(plugin)
        })
        .await
}

// FR-PLUGIN-052, NFR-PLUGIN-001
#[tokio::test]
async fn a_call_s_memories_count_together_against_its_limit() {
    let runtime = Runtime::new().unwrap();
    let memories = |instances, memories| Creates {
        instances,
        memories,
        pages: 160,
        ..Creates::default()
    };
    // One memory of 10 MiB fits in 16.
    let loaded = load_within_16_mib(&runtime, &instances_plugin(memories(1, 1)))
        .await
        .unwrap();
    assert_eq!(call(&loaded, "one", vec![]).await.answer, Ok(json!(1)));

    let too_much = LoadError {
        step: LoadStep::Start,
        message: "The call used more memory than its limit of 16 MiB.".to_owned(),
    };
    // Two of them, in one instance or in two, do not.
    for plugin in [memories(1, 2), memories(2, 1)] {
        assert_eq!(
            load_within_16_mib(&runtime, &instances_plugin(plugin))
                .await
                .unwrap_err(),
            too_much
        );
    }
}

// NFR-PLUGIN-001
#[tokio::test]
async fn a_call_creates_a_few_instances_memories_and_tables_at_most() {
    let runtime = Runtime::new().unwrap();
    let loads = |what: Creates| {
        let runtime = &runtime;
        async move { load_within_16_mib(runtime, &instances_plugin(what)).await }
    };
    let start_failure = |what: Creates| {
        let loads = &loads;
        async move {
            let error = loads(what).await.unwrap_err();
            assert_eq!(error.step, LoadStep::Start, "{error}");
            error.message
        }
    };
    let instances = |instances| Creates {
        instances,
        ..Creates::default()
    };
    loads(instances(32)).await.unwrap();
    let message = start_failure(instances(33)).await;
    assert!(message.contains("instance count"), "{message}");

    let memories = |memories| Creates {
        memories,
        ..Creates::default()
    };
    loads(memories(16)).await.unwrap();
    let message = start_failure(memories(17)).await;
    assert!(message.contains("memory count"), "{message}");

    let tables = |tables, elements| Creates {
        tables,
        elements,
        ..Creates::default()
    };
    loads(tables(32, 1)).await.unwrap();
    let message = start_failure(tables(33, 1)).await;
    assert!(message.contains("table count"), "{message}");

    // 100,000 table elements in all: one table of 60,000 fits, two do not.
    loads(tables(1, 60_000)).await.unwrap();
    let message = start_failure(tables(2, 60_000)).await;
    assert!(message.contains("table"), "{message}");
}

// FR-PLUGIN-054
#[tokio::test]
async fn requests_past_the_calls_limit_are_refused() {
    let runtime = Runtime::new().unwrap();
    let loaded = fixture(
        &runtime,
        Limits {
            requests_per_call: 2,
            ..Limits::default()
        },
    )
    .await;
    let outcome = call(
        &loaded,
        "fetch_many",
        vec![json!("https://api.example.com/items"), json!(3)],
    )
    .await;
    assert_eq!(
        outcome.answer.unwrap(),
        json!(["200", "200", "too-many-requests"])
    );
    assert_eq!(outcome.requests, 2);
    assert!(
        messages(&outcome.logs).contains(&"Refused a request: a call sends at most 2.".to_owned())
    );
}

// FR-PLUGIN-040, FR-PLUGIN-045, FR-PLUGIN-046
#[tokio::test]
async fn a_request_without_a_grant_is_denied_and_logged_by_its_host_only() {
    let runtime = Runtime::new().unwrap();
    let loaded = fixture(&runtime, Limits::default()).await;
    let transport = Arc::new(FakeTransport::new(204, ""));
    let outcome = loaded
        .call(
            "fetch",
            vec![json!("https://other.example.org/private/path?key=1")],
            context(transport.clone()),
        )
        .await;
    let answer = outcome.answer.unwrap_err();
    assert!(
        answer.starts_with("denied: other.example.org is refused"),
        "{answer}"
    );
    let lines = messages(&outcome.logs);
    let refused = lines
        .iter()
        .find(|line| line.starts_with("Refused a request to other.example.org"))
        .unwrap();
    assert!(
        !refused.contains("private") && !refused.contains("key"),
        "{refused}"
    );
    assert!(transport.requests().is_empty());

    // A granted request is sent, without the headers a plugin may not set.
    let outcome = loaded
        .call(
            "fetch",
            vec![json!("https://api.example.com/x")],
            context(transport.clone()),
        )
        .await;
    assert_eq!(outcome.answer.unwrap(), json!(204));
    let sent = transport.requests();
    assert_eq!(
        sent[0].headers,
        [("x-fixture".to_owned(), "yes".to_owned())]
    );
}

// FR-PLUGIN-055
#[tokio::test]
async fn at_most_eight_calls_run_at_once() {
    let runtime = Runtime::new().unwrap();
    let loaded = Arc::new(fixture(&runtime, Limits::default()).await);
    let mut transport = FakeTransport::new(200, "{}");
    transport.delay = Duration::from_millis(150);
    let transport = Arc::new(transport);
    // Spawned, as the server runs them: a call's future is `Send`.
    let calls = (0..12)
        .map(|_| {
            let loaded = loaded.clone();
            let transport = transport.clone();
            tokio::spawn(async move {
                loaded
                    .call(
                        "fetch",
                        vec![json!("https://api.example.com/slow")],
                        context(transport),
                    )
                    .await
            })
        })
        .collect::<Vec<_>>();
    for call in calls {
        assert_eq!(call.await.unwrap().answer, Ok(json!(200)));
    }
    assert_eq!(
        transport
            .most_in_flight
            .load(std::sync::atomic::Ordering::SeqCst),
        planrs_plugins::runtime::MAX_CONCURRENT_CALLS
    );
}

// FR-PLUGIN-051
#[tokio::test]
async fn standard_output_and_error_are_log_lines() {
    let runtime = Runtime::new().unwrap();
    let loaded = fixture(&runtime, Limits::default()).await;
    let outcome = call(&loaded, "shout", vec![json!("hello")]).await;
    let plugin_lines = outcome
        .logs
        .iter()
        .filter(|line| line.source == LogSource::Plugin)
        .map(|line| (line.level, line.message.as_str()))
        .collect::<Vec<_>>();
    assert_eq!(
        plugin_lines,
        [(LogLevel::Info, "hello"), (LogLevel::Warn, "hello!")]
    );
}

// FR-PLUGIN-061
#[tokio::test]
async fn a_call_keeps_200_lines_of_2_kib_at_most() {
    let runtime = Runtime::new().unwrap();
    let loaded = fixture(&runtime, Limits::default()).await;
    let outcome = call(&loaded, "chatter", vec![json!(250), json!(10)]).await;
    assert_eq!(outcome.answer.unwrap(), json!(250));
    assert_eq!(outcome.logs.len(), 201);
    let last = outcome.logs.last().unwrap();
    assert_eq!(last.source, LogSource::Host);
    assert!(
        last.message.starts_with("50 more lines"),
        "{}",
        last.message
    );

    let outcome = call(&loaded, "chatter", vec![json!(1), json!(5000)]).await;
    let line = &outcome.logs[0].message;
    assert!(line.len() <= 2048, "{}", line.len());
    assert!(line.ends_with('…'));
}

// FR-PLUGIN-034
#[tokio::test]
async fn secrets_are_replaced_in_log_lines_and_failures() {
    let runtime = Runtime::new().unwrap();
    let loaded = runtime
        .load(LoadSpec {
            secrets: BTreeMap::from([("token".to_owned(), "s3cret-token".to_owned())]),
            ..spec(FIXTURE)
        })
        .await
        .unwrap();
    let outcome = call(&loaded, "leak", vec![]).await;
    assert_eq!(outcome.answer.unwrap_err(), "failed with [secret]");
    let lines = messages(&outcome.logs);
    assert!(
        lines.contains(&"the token is [secret]".to_owned()),
        "{lines:?}"
    );
    assert!(lines.contains(&"token=[secret]".to_owned()), "{lines:?}");
    assert!(
        lines.iter().all(|line| !line.contains("s3cret-token")),
        "{lines:?}"
    );
}

// NFR-PLUGIN-001
#[tokio::test]
async fn a_malformed_answer_fails_the_call_only() {
    let runtime = Runtime::new().unwrap();
    let loaded = fixture(&runtime, Limits::default()).await;
    // `parse` gives back its text as `json`; a text that is not JSON cannot
    // be read.
    let answer = loaded
        .call("parse", vec![json!("ignored")], quiet())
        .await
        .answer;
    assert_eq!(answer.unwrap(), json!("ignored"));
    let deep = (0..40).fold(json!(1), |inner, _| json!([inner]));
    let answer = loaded.call("parse", vec![deep], quiet()).await.answer;
    assert_eq!(
        answer.unwrap_err(),
        "The plugin's answer cannot be read: it nests deeper than 32 levels"
    );
}

// NFR-PLUGIN-001
#[tokio::test]
async fn an_answer_larger_than_a_plugin_may_hand_over_fails_the_call_only() {
    let runtime = Runtime::new().unwrap();
    let loaded = fixture(&runtime, Limits::default()).await;
    // `parse` gives back its text. 5 MiB is more than a plugin may hand the
    // server at once: the server does not take it.
    let outcome = call(&loaded, "parse", vec![json!("x".repeat(5 * 1024 * 1024))]).await;
    assert_eq!(
        outcome.answer.unwrap_err(),
        "The plugin handed the server more than 4 MiB at once."
    );
    // 2 MiB is handed over, but is longer than a `json` answer may be.
    let answer = call(&loaded, "parse", vec![json!("x".repeat(2 * 1024 * 1024))])
        .await
        .answer;
    assert_eq!(
        answer.unwrap_err(),
        "The plugin's answer cannot be read: it holds `json` longer than 1048576 bytes"
    );
    // The plugin still works.
    assert_eq!(
        call(&loaded, "maybe", vec![json!(true)])
            .await
            .answer
            .unwrap(),
        json!(42)
    );
}

// FR-PLUGIN-103
#[tokio::test]
async fn request_timeout_caps_outbound_http_and_limits_clamp_to_bounds() {
    struct CaptureTimeoutTransport {
        seen_timeout: Mutex<Option<Duration>>,
    }

    #[async_trait::async_trait]
    impl Transport for CaptureTimeoutTransport {
        async fn send(
            &self,
            _request: HttpRequest,
            _grant: &Grant,
            limits: &TransportLimits,
        ) -> Result<HttpResponse, HttpFailure> {
            *self.seen_timeout.lock().unwrap() = Some(limits.timeout);
            Ok(HttpResponse {
                status: 200,
                headers: Vec::new(),
                body: b"ok".to_vec(),
            })
        }
    }

    // Clamping enforces both MIN and MAX across every sandbox parameter.
    let low = Limits {
        memory_mib: 0,
        call_timeout_ms: 1,
        request_timeout_ms: 5,
        requests_per_call: 0,
        storage_bytes: 0,
        background_allowed: false,
        background_requests_per_minute: 0,
        background_events_per_minute: 0,
    }
    .clamped();
    assert_eq!(low.memory_mib, Limits::MIN.memory_mib);
    assert_eq!(low.call_timeout_ms, Limits::MIN.call_timeout_ms);
    assert_eq!(low.request_timeout_ms, Limits::MIN.request_timeout_ms);

    let high = Limits {
        memory_mib: 9999,
        call_timeout_ms: 999_999,
        request_timeout_ms: 999_999,
        requests_per_call: 999,
        storage_bytes: 999_999_999,
        background_allowed: true,
        background_requests_per_minute: 9999,
        background_events_per_minute: 9999,
    }
    .clamped();
    assert_eq!(high, Limits::MAX);

    // Foreground HTTP timeout is capped by request_timeout_ms even when call_timeout_ms is larger.
    let runtime = Runtime::new().unwrap();
    let loaded = fixture(
        &runtime,
        Limits {
            call_timeout_ms: 10_000,
            request_timeout_ms: 350,
            ..Limits::default()
        },
    )
    .await;
    let transport = Arc::new(CaptureTimeoutTransport {
        seen_timeout: Mutex::new(None),
    });
    let outcome = loaded
        .call(
            "fetch",
            vec![json!("https://api.example.com/slow")],
            CallContext {
                transport: transport.clone(),
                storage: BTreeMap::new(),
            },
        )
        .await;
    assert_eq!(outcome.answer.unwrap(), json!(200));
    let seen = transport.seen_timeout.lock().unwrap().unwrap();
    assert_eq!(seen, Duration::from_millis(350));

    // When remaining call_timeout_ms is smaller than request_timeout_ms, foreground HTTP is
    // bounded by the remaining call budget.
    let loaded_short_call = fixture(
        &runtime,
        Limits {
            call_timeout_ms: 400,
            request_timeout_ms: 8_000,
            ..Limits::default()
        },
    )
    .await;
    let transport_short = Arc::new(CaptureTimeoutTransport {
        seen_timeout: Mutex::new(None),
    });
    let outcome_short = loaded_short_call
        .call(
            "fetch",
            vec![json!("https://api.example.com/short")],
            CallContext {
                transport: transport_short.clone(),
                storage: BTreeMap::new(),
            },
        )
        .await;
    assert_eq!(outcome_short.answer.unwrap(), json!(200));
    let seen_short = transport_short.seen_timeout.lock().unwrap().unwrap();
    assert!(
        seen_short <= Duration::from_millis(400),
        "expected timeout capped by remaining call budget <= 400ms, got {seen_short:?}"
    );

    // Manifest SandboxRequest clamping and legacy JSON compatibility without request_timeout_ms.
    let from_req_low = Limits::from_request(&SandboxRequest {
        request_timeout_ms: Some(1),
        call_timeout_ms: Some(10),
        ..SandboxRequest::default()
    });
    assert_eq!(
        from_req_low.request_timeout_ms,
        Limits::MIN.request_timeout_ms
    );
    assert_eq!(from_req_low.call_timeout_ms, Limits::MIN.call_timeout_ms);

    let from_req_high = Limits::from_request(&SandboxRequest {
        request_timeout_ms: Some(999_999),
        ..SandboxRequest::default()
    });
    assert_eq!(
        from_req_high.request_timeout_ms,
        Limits::MAX.request_timeout_ms
    );

    let legacy_limits: Limits = serde_json::from_value(json!({
        "memory_mib": 16,
        "call_timeout_ms": 5000,
        "requests_per_call": 4,
        "storage_bytes": 65536,
        "background_allowed": false,
        "background_requests_per_minute": 30,
        "background_events_per_minute": 30
    }))
    .unwrap();
    assert_eq!(
        legacy_limits.request_timeout_ms,
        Limits::default().request_timeout_ms
    );
}
