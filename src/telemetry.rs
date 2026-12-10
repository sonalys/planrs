//! OpenTelemetry wiring for the server.
//!
//! The subscriber always creates OpenTelemetry spans so trace and span ids are
//! available to local logs. OTLP export is enabled when an exporter endpoint is
//! configured through the standard OpenTelemetry environment variables.

use std::{
    env,
    error::Error,
    fmt,
    sync::{Arc, OnceLock},
    time::{Duration, Instant, SystemTime},
};

use async_trait::async_trait;
use axum::{
    extract::{MatchedPath, Request},
    http::{HeaderMap, HeaderName, HeaderValue, header::USER_AGENT},
    middleware::Next,
    response::Response,
};
use opentelemetry::{
    Context, KeyValue, global,
    propagation::Extractor,
    trace::{Span, SpanKind, Status, TraceContextExt, Tracer, TracerProvider as _},
};
use opentelemetry_appender_tracing::layer::OpenTelemetryTracingBridge;
use opentelemetry_http::{
    Bytes as OtelBytes, HttpClient, HttpError, Request as OtelRequest, Response as OtelResponse,
};
use opentelemetry_otlp::{
    LogExporter, Protocol, SpanExporter, WithExportConfig as _, WithHttpConfig as _,
};
use opentelemetry_sdk::{
    Resource,
    logs::SdkLoggerProvider,
    propagation::TraceContextPropagator,
    trace::{SdkTracer, SdkTracerProvider},
};
use tracing::{
    Dispatch, Instrument, Subscriber,
    dispatcher::WeakDispatch,
    field,
    field::{Field, Visit},
    info_span,
};
use tracing_opentelemetry::{OpenTelemetrySpanExt, get_otel_context};
use tracing_subscriber::{
    EnvFilter,
    fmt::{FmtContext, FormatEvent, FormatFields, format::Writer},
    layer::{Context as LayerContext, Layer, SubscriberExt},
    registry::LookupSpan,
    util::SubscriberInitExt,
};

const DEFAULT_FILTER: &str = "info,sqlx::query=debug";
const DEFAULT_SERVICE_NAME: &str = "planrs";
const SERVER_TIMING_HEADER: HeaderName = HeaderName::from_static("server-timing");
const TRACERESPONSE_HEADER: HeaderName = HeaderName::from_static("traceresponse");

/// Supported OTLP transport protocols (`NFR-OBS-003`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum OtlpProtocol {
    Grpc,
    HttpJson,
    HttpProtobuf,
}

fn parse_otlp_protocol(var_name: &str, value: &str) -> Result<OtlpProtocol, String> {
    match value.trim() {
        "grpc" => Ok(OtlpProtocol::Grpc),
        "http/json" => Ok(OtlpProtocol::HttpJson),
        "http/protobuf" => Ok(OtlpProtocol::HttpProtobuf),
        other => Err(format!(
            "{var_name} must be grpc, http/json, or http/protobuf, got {other:?}"
        )),
    }
}

/// Resolves the OTLP transport for one signal from its signal-specific
/// protocol variable, falling back to `OTEL_EXPORTER_OTLP_PROTOCOL`, and
/// defaulting to `grpc` for backward compatibility (`NFR-OBS-003`).
fn resolve_otlp_protocol(
    signal_var: &str,
    signal_value: Option<&str>,
    general_value: Option<&str>,
) -> Result<OtlpProtocol, String> {
    if let Some(value) = signal_value
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return parse_otlp_protocol(signal_var, value);
    }
    if let Some(value) = general_value
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return parse_otlp_protocol("OTEL_EXPORTER_OTLP_PROTOCOL", value);
    }
    Ok(OtlpProtocol::Grpc)
}

/// Adapts `planrs`'s existing `reqwest` (`rustls` + `ring`) client to
/// `opentelemetry-http`, avoiding a second TLS stack or blocking client while
/// safely executing from `opentelemetry_sdk`'s dedicated batch thread.
#[derive(Clone, Debug)]
struct OtlpReqwestClient {
    client: reqwest::Client,
    runtime: tokio::runtime::Handle,
}

impl OtlpReqwestClient {
    fn new() -> Result<Self, Box<dyn Error>> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()?;
        Ok(Self {
            client,
            runtime: tokio::runtime::Handle::current(),
        })
    }

    async fn execute(
        &self,
        request: OtelRequest<OtelBytes>,
    ) -> Result<OtelResponse<OtelBytes>, HttpError> {
        let (parts, body) = request.into_parts();
        let mut builder = self
            .client
            .request(parts.method, parts.uri.to_string())
            .body(body);
        for (name, value) in &parts.headers {
            builder = builder.header(name, value);
        }
        let response = builder
            .send()
            .await
            .map_err(|error| -> HttpError { Box::new(error) })?;
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = response
            .bytes()
            .await
            .map_err(|error| -> HttpError { Box::new(error) })?;
        let mut out = OtelResponse::builder().status(status);
        if let Some(out_headers) = out.headers_mut() {
            *out_headers = headers;
        }
        out.body(bytes)
            .map_err(|error| -> HttpError { Box::new(error) })
    }
}

#[async_trait]
impl HttpClient for OtlpReqwestClient {
    async fn send_bytes(
        &self,
        request: OtelRequest<OtelBytes>,
    ) -> Result<OtelResponse<OtelBytes>, HttpError> {
        if tokio::runtime::Handle::try_current().is_ok() {
            self.execute(request).await
        } else {
            let this = self.clone();
            self.runtime.block_on(this.execute(request))
        }
    }
}

fn build_span_exporter(protocol: OtlpProtocol) -> Result<SpanExporter, Box<dyn Error>> {
    let exporter = match protocol {
        OtlpProtocol::Grpc => SpanExporter::builder().with_tonic().build()?,
        OtlpProtocol::HttpJson => SpanExporter::builder()
            .with_http()
            .with_http_client(OtlpReqwestClient::new()?)
            .with_protocol(Protocol::HttpJson)
            .build()?,
        OtlpProtocol::HttpProtobuf => SpanExporter::builder()
            .with_http()
            .with_http_client(OtlpReqwestClient::new()?)
            .with_protocol(Protocol::HttpBinary)
            .build()?,
    };
    Ok(exporter)
}

fn build_log_exporter(protocol: OtlpProtocol) -> Result<LogExporter, Box<dyn Error>> {
    let exporter = match protocol {
        OtlpProtocol::Grpc => LogExporter::builder().with_tonic().build()?,
        OtlpProtocol::HttpJson => LogExporter::builder()
            .with_http()
            .with_http_client(OtlpReqwestClient::new()?)
            .with_protocol(Protocol::HttpJson)
            .build()?,
        OtlpProtocol::HttpProtobuf => LogExporter::builder()
            .with_http()
            .with_http_client(OtlpReqwestClient::new()?)
            .with_protocol(Protocol::HttpBinary)
            .build()?,
    };
    Ok(exporter)
}

/// Keeps the SDK providers alive for the process lifetime and flushes them on
/// shutdown.
pub struct TelemetryGuard {
    tracer_provider: Option<SdkTracerProvider>,
    logger_provider: Option<SdkLoggerProvider>,
}

impl Drop for TelemetryGuard {
    fn drop(&mut self) {
        if let Some(provider) = self.tracer_provider.take() {
            let _ = provider.shutdown();
        }
        if let Some(provider) = self.logger_provider.take() {
            let _ = provider.shutdown();
        }
    }
}

/// The HTTP client's libraries name the host they connect to in their debug
/// events; link previews connect to hosts members chose, so those libraries
/// never log below `info`, whatever `RUST_LOG` says (`NFR-UNFURL-003`).
fn without_link_hosts(filter: EnvFilter) -> EnvFilter {
    ["reqwest=info", "hyper_util=info", "hyper=info"]
        .into_iter()
        .filter_map(|directive| directive.parse().ok())
        .fold(filter, EnvFilter::add_directive)
}

pub fn init() -> Result<TelemetryGuard, Box<dyn Error>> {
    let filter = without_link_hosts(
        EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(DEFAULT_FILTER)),
    );
    if env::var("OTEL_SDK_DISABLED").is_ok_and(|value| value.eq_ignore_ascii_case("true")) {
        tracing_subscriber::registry()
            .with(filter)
            .with(tracing_subscriber::fmt::layer().event_format(TraceContextFormat::default()))
            .try_init()?;
        return Ok(TelemetryGuard {
            tracer_provider: None,
            logger_provider: None,
        });
    }
    let general_endpoint = env::var_os("OTEL_EXPORTER_OTLP_ENDPOINT");
    let trace_endpoint = env::var_os("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT");
    let log_endpoint = env::var_os("OTEL_EXPORTER_OTLP_LOGS_ENDPOINT");
    let export_traces = general_endpoint.is_some() || trace_endpoint.is_some();
    let export_logs = general_endpoint.is_some() || log_endpoint.is_some();
    let service_name =
        env::var("OTEL_SERVICE_NAME").unwrap_or_else(|_| DEFAULT_SERVICE_NAME.to_string());
    let resource = Resource::builder().with_service_name(service_name).build();

    let general_protocol = env::var("OTEL_EXPORTER_OTLP_PROTOCOL").ok();
    let mut tracer_builder = SdkTracerProvider::builder().with_resource(resource.clone());
    let mut logger_builder = SdkLoggerProvider::builder().with_resource(resource);
    if export_traces {
        let trace_protocol = env::var("OTEL_EXPORTER_OTLP_TRACES_PROTOCOL").ok();
        let protocol = resolve_otlp_protocol(
            "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL",
            trace_protocol.as_deref(),
            general_protocol.as_deref(),
        )?;
        let exporter = build_span_exporter(protocol)?;
        tracer_builder = tracer_builder.with_batch_exporter(exporter);
    }
    if export_logs {
        let log_protocol = env::var("OTEL_EXPORTER_OTLP_LOGS_PROTOCOL").ok();
        let protocol = resolve_otlp_protocol(
            "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL",
            log_protocol.as_deref(),
            general_protocol.as_deref(),
        )?;
        let exporter = build_log_exporter(protocol)?;
        logger_builder = logger_builder.with_batch_exporter(exporter);
    }

    let tracer_provider = tracer_builder.build();
    let logger_provider = logger_builder.build();
    global::set_tracer_provider(tracer_provider.clone());
    global::set_text_map_propagator(TraceContextPropagator::new());

    let tracer = tracer_provider.tracer("planrs");
    let dispatch = Arc::new(OnceLock::new());
    let query_spans = SqlxQuerySpans::with_dispatch(tracer.clone(), Arc::clone(&dispatch));
    let telemetry = tracing_opentelemetry::layer().with_tracer(tracer);
    let fmt_layer =
        tracing_subscriber::fmt::layer().event_format(TraceContextFormat::with_dispatch(dispatch));

    if export_logs {
        let logs = OpenTelemetryTracingBridge::new(&logger_provider);
        tracing_subscriber::registry()
            .with(filter)
            .with(telemetry)
            .with(query_spans)
            .with(fmt_layer)
            .with(logs)
            .try_init()?;
    } else {
        tracing_subscriber::registry()
            .with(filter)
            .with(telemetry)
            .with(query_spans)
            .with(fmt_layer)
            .try_init()?;
    }

    Ok(TelemetryGuard {
        tracer_provider: Some(tracer_provider),
        logger_provider: export_logs.then_some(logger_provider),
    })
}

/// Turns `SQLx`'s per-query tracing events into short client spans with the real
/// execution duration. `SQLx` emits the event after the query finishes, so the
/// span start time is derived from the reported elapsed time.
#[derive(Clone)]
struct SqlxQuerySpans {
    tracer: SdkTracer,
    dispatch: Arc<OnceLock<WeakDispatch>>,
}

impl SqlxQuerySpans {
    fn with_dispatch(tracer: SdkTracer, dispatch: Arc<OnceLock<WeakDispatch>>) -> Self {
        Self { tracer, dispatch }
    }
}

/// Extracts the active OpenTelemetry [`Context`] for a registry span using a
/// captured [`WeakDispatch`].
///
/// Inside [`Layer::on_event`] and [`FormatEvent::format_event`], `tracing`'s
/// dispatcher re-entrancy guard makes `tracing::Span::current()` return
/// `Span::none()`, so resolving via [`get_otel_context`] with the registered
/// dispatch is required to propagate the active `trace_id` and `span_id`.
fn otel_context_from_span_id(
    span_id: &tracing::span::Id,
    dispatch: &OnceLock<WeakDispatch>,
) -> Option<Context> {
    let dispatch = dispatch.get()?.upgrade()?;
    get_otel_context(span_id, &dispatch)
}

impl<S> Layer<S> for SqlxQuerySpans
where
    S: Subscriber + for<'a> LookupSpan<'a>,
{
    fn on_register_dispatch(&self, collector: &Dispatch) {
        let _ = self.dispatch.set(collector.downgrade());
    }

    fn on_event(&self, event: &tracing::Event<'_>, ctx: LayerContext<'_, S>) {
        if event.metadata().target() != "sqlx::query" {
            return;
        }

        let mut visitor = SqlxEventVisitor::default();
        event.record(&mut visitor);
        let elapsed = Duration::from_secs_f64(visitor.elapsed_secs.max(0.0));
        let end = SystemTime::now();
        let start = end.checked_sub(elapsed).unwrap_or(end);

        let mut attributes = vec![
            KeyValue::new("db.system.name", "postgresql"),
            KeyValue::new("db.query.summary", visitor.summary),
        ];
        if !visitor.statement.is_empty() {
            attributes.push(KeyValue::new("db.statement", visitor.statement));
        }
        if visitor.rows_returned > 0 {
            attributes.push(KeyValue::new(
                "db.response.returned_rows",
                i64::try_from(visitor.rows_returned).unwrap_or(i64::MAX),
            ));
        }
        if visitor.rows_affected > 0 {
            attributes.push(KeyValue::new(
                "db.rows_affected",
                i64::try_from(visitor.rows_affected).unwrap_or(i64::MAX),
            ));
        }

        let builder = self
            .tracer
            .span_builder("db.query")
            .with_kind(SpanKind::Client)
            .with_start_time(start)
            .with_attributes(attributes);
        let parent = ctx
            .event_span(event)
            .map(|span| span.id())
            .and_then(|id| otel_context_from_span_id(&id, &self.dispatch))
            .unwrap_or_else(Context::current);
        let mut span = self.tracer.build_with_context(builder, &parent);
        span.end_with_timestamp(end);
    }
}

#[derive(Default)]
struct SqlxEventVisitor {
    summary: String,
    statement: String,
    elapsed_secs: f64,
    rows_returned: u64,
    rows_affected: u64,
}

impl SqlxEventVisitor {
    fn debug_value(value: &dyn fmt::Debug) -> String {
        let value = format!("{value:?}");
        value
            .strip_prefix('"')
            .and_then(|value| value.strip_suffix('"'))
            .unwrap_or(&value)
            .to_string()
    }
}

impl Visit for SqlxEventVisitor {
    fn record_str(&mut self, field: &Field, value: &str) {
        match field.name() {
            "summary" if self.summary.is_empty() => self.summary = value.to_string(),
            "db.statement" if self.statement.is_empty() => self.statement = value.to_string(),
            _ => {}
        }
    }

    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        match field.name() {
            "summary" if self.summary.is_empty() => self.summary = Self::debug_value(value),
            "db.statement" if self.statement.is_empty() => {
                self.statement = Self::debug_value(value);
            }
            _ => {}
        }
    }

    fn record_f64(&mut self, field: &Field, value: f64) {
        if field.name() == "elapsed_secs" {
            self.elapsed_secs = value;
        }
    }

    fn record_u64(&mut self, field: &Field, value: u64) {
        match field.name() {
            "rows_returned" => self.rows_returned = value,
            "rows_affected" => self.rows_affected = value,
            _ => {}
        }
    }
}

/// What a request is recorded as. A matched route is recorded by its
/// template: path parameters can be credentials (an invitation code is one),
/// so their values stay out of spans and logs. Unmatched paths are static
/// assets and client routes, and are recorded as sent.
fn route_label(request: &Request) -> String {
    request.extensions().get::<MatchedPath>().map_or_else(
        || request.uri().path().to_string(),
        |matched| matched.as_str().to_string(),
    )
}

/// Query parameters whose values traces must not record: credentials or
/// protocol secrets, such as the single sign-on callback's authorization code
/// (`NFR-OIDC-002`), and the name of an uploaded file (`NFR-BLOB-002`).
const SECRET_QUERY_PARAMETERS: [&str; 10] = [
    "code",
    "state",
    "nonce",
    "token",
    "id_token",
    "access_token",
    "refresh_token",
    "code_verifier",
    "session_state",
    "name",
];

/// The query string as traces may record it: every secret parameter keeps
/// its name and loses its value.
fn loggable_query(query: &str) -> String {
    query
        .split('&')
        .map(|pair| match pair.split_once('=') {
            Some((name, _))
                if SECRET_QUERY_PARAMETERS.contains(&name.to_ascii_lowercase().as_str()) =>
            {
                format!("{name}=[redacted]")
            }
            _ => pair.to_string(),
        })
        .collect::<Vec<_>>()
        .join("&")
}

/// Axum middleware that starts the server span, joins an incoming W3C
/// `traceparent`, and records the HTTP semantic-convention attributes.
pub async fn trace_http(request: Request, next: Next) -> Response {
    let method = request.method().clone();
    let query = loggable_query(request.uri().query().unwrap_or(""));
    let route = route_label(&request);
    let path = route.clone();
    let user_agent = request
        .headers()
        .get(USER_AGENT)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    let parent = global::get_text_map_propagator(|propagator| {
        propagator.extract(&HeaderExtractor(request.headers()))
    });

    let span = info_span!(
        "http.server.request",
        "otel.kind" = "server",
        "http.request.method" = %method,
        "url.path" = %path,
        "url.query" = %query,
        "http.route" = %route,
        "user_agent.original" = %user_agent,
        "http.response.status_code" = field::Empty,
        "http.server.request.duration" = field::Empty,
        "error.type" = field::Empty,
    );
    let _ = span.set_parent(parent);

    let started = Instant::now();
    let mut response = next.run(request).instrument(span.clone()).await;
    let elapsed = started.elapsed();
    let status = response.status();

    span.record("http.response.status_code", status.as_u16());
    span.record("http.server.request.duration", elapsed.as_secs_f64());
    if status.is_client_error() || status.is_server_error() {
        span.record("error.type", status.as_str());
    }
    if status.is_server_error() {
        span.set_status(Status::error("HTTP server error"));
    }

    // NFR-OBS-004: expose request duration and active W3C trace correlation
    // on HTTP responses for local probes, browser DevTools, and agents.
    let timing = format!("app;dur={:.2}", elapsed.as_secs_f64() * 1000.0);
    if let Ok(value) = HeaderValue::from_str(&timing) {
        response.headers_mut().append(SERVER_TIMING_HEADER, value);
    }
    let context = span.context();
    let otel_span = context.span();
    let span_context = otel_span.span_context();
    if span_context.is_valid() {
        let traceresponse = format!(
            "00-{}-{}-{:02x}",
            span_context.trace_id(),
            span_context.span_id(),
            span_context.trace_flags().to_u8(),
        );
        if let Ok(value) = HeaderValue::from_str(&traceresponse) {
            response.headers_mut().insert(TRACERESPONSE_HEADER, value);
        }
    }

    response
}

struct HeaderExtractor<'a>(&'a HeaderMap);

impl Extractor for HeaderExtractor<'_> {
    fn get(&self, key: &str) -> Option<&str> {
        self.0.get(key).and_then(|value| value.to_str().ok())
    }

    fn keys(&self) -> Vec<&str> {
        self.0.keys().map(HeaderName::as_str).collect()
    }
}

/// Prefixes every formatted event with the active OpenTelemetry trace and span
/// ids so plain-text logs can be correlated with exported traces.
struct TraceContextFormat {
    inner: tracing_subscriber::fmt::format::Format,
    dispatch: Option<Arc<OnceLock<WeakDispatch>>>,
}

impl Default for TraceContextFormat {
    fn default() -> Self {
        Self {
            inner: tracing_subscriber::fmt::format(),
            dispatch: None,
        }
    }
}

impl TraceContextFormat {
    fn with_dispatch(dispatch: Arc<OnceLock<WeakDispatch>>) -> Self {
        Self {
            inner: tracing_subscriber::fmt::format(),
            dispatch: Some(dispatch),
        }
    }
}

impl<S, N> FormatEvent<S, N> for TraceContextFormat
where
    S: Subscriber + for<'a> LookupSpan<'a>,
    N: for<'a> FormatFields<'a> + 'static,
{
    fn format_event(
        &self,
        ctx: &FmtContext<'_, S, N>,
        mut writer: Writer<'_>,
        event: &tracing::Event<'_>,
    ) -> fmt::Result {
        if let Some(context) = self.dispatch.as_deref().and_then(|dispatch| {
            let id = ctx.lookup_current()?.id();
            otel_context_from_span_id(&id, dispatch)
        }) {
            let otel_span = context.span();
            let span_context = otel_span.span_context();
            if span_context.is_valid() {
                write!(
                    &mut writer,
                    "trace_id={} span_id={} ",
                    span_context.trace_id(),
                    span_context.span_id()
                )?;
            }
        }
        self.inner.format_event(ctx, writer, event)
    }
}

#[cfg(test)]
mod tests {

    //! Observability requirements.
    //!
    //! - Every HTTP request is a server span, incoming W3C `traceparent`
    //!   headers continue an upstream trace, and onboarding/maintenance jobs run
    //!   in named spans. Console logs carry the active `trace_id`/`span_id`.
    //! - `sqlx` queries produce `db.query` client spans with execution duration,
    //!   query summary, statement, and row counts. Logs include `elapsed` and
    //!   `elapsed_secs`, and the default filter enables `sqlx::query=debug`.
    //!   Slow statements are logged at warn level.
    //! - Repository, access-check, GraphQL, handler, onboarding, setup, and
    //!   maintenance work is nested below the request span. CRDT work emits
    //!   `crdt.*` spans; the access model emits `rebac.*`, `authz.check`,
    //!   `authz.list_objects`, and `authz.list_subjects` spans.
    //! - WebSocket traffic is traced per operation (`ws.message` and `ws.event`
    //!   are roots, awareness frames stay on the session span, and
    //!   `websocket.session` covers the connection lifecycle).

    use super::*;

    // NFR-OBS-002
    #[tokio::test]
    async fn requests_are_labelled_by_route_template_not_by_path_values() {
        use std::sync::{Arc, Mutex};

        use axum::{Router, body::Body, middleware::from_fn, routing::get};
        use tower::ServiceExt as _;

        let labels = Arc::new(Mutex::new(Vec::new()));
        let recorded = labels.clone();
        // The layout of the real router: routes nested under `/api`, with the
        // tracing middleware outside the nest.
        let app = Router::new()
            .nest(
                "/api",
                Router::new().route("/invitations/code/{code}", get(|| async {})),
            )
            .layer(from_fn(move |request: Request, next: Next| {
                let recorded = recorded.clone();
                async move {
                    recorded.lock().unwrap().push(route_label(&request));
                    next.run(request).await
                }
            }));

        for path in ["/api/invitations/code/s3cr3t-c0de", "/assets/app.js"] {
            let request = Request::builder().uri(path).body(Body::empty()).unwrap();
            app.clone().oneshot(request).await.unwrap();
        }
        assert_eq!(
            *labels.lock().unwrap(),
            ["/api/invitations/code/{code}", "/assets/app.js"]
        );
    }

    #[test]
    fn default_filter_enables_sql_query_timing() {
        let filter = EnvFilter::new(DEFAULT_FILTER);
        assert!(filter.to_string().contains("sqlx::query=debug"));
    }

    // NFR-OIDC-002
    #[test]
    fn secret_query_parameters_are_redacted() {
        assert_eq!(
            loggable_query("code=abc123&state=xyz&return=%23%2F&sso_error=expired"),
            "code=[redacted]&state=[redacted]&return=%23%2F&sso_error=expired"
        );
        assert_eq!(
            loggable_query("error=access_denied&state=s"),
            "error=access_denied&state=[redacted]"
        );
        assert_eq!(loggable_query("CODE=abc"), "CODE=[redacted]");
        assert_eq!(loggable_query(""), "");
        assert_eq!(loggable_query("flag"), "flag");
    }

    // NFR-BLOB-002
    #[test]
    fn uploaded_file_names_are_redacted() {
        assert_eq!(
            loggable_query("document=0190a000-0000-7000-8000-000000000001&name=Payroll%202026.pdf"),
            "document=0190a000-0000-7000-8000-000000000001&name=[redacted]"
        );
    }

    // NFR-OBS-003
    #[test]
    fn otlp_protocol_defaults_to_grpc_and_validates_overrides() {
        let resolve = |signal, general| {
            resolve_otlp_protocol("OTEL_EXPORTER_OTLP_TRACES_PROTOCOL", signal, general)
        };
        assert_eq!(resolve(None, None), Ok(OtlpProtocol::Grpc));
        assert_eq!(resolve(Some("  "), Some("")), Ok(OtlpProtocol::Grpc));
        assert_eq!(resolve(None, Some("grpc")), Ok(OtlpProtocol::Grpc));
        assert_eq!(resolve(None, Some("http/json")), Ok(OtlpProtocol::HttpJson));
        assert_eq!(
            resolve(None, Some(" http/protobuf ")),
            Ok(OtlpProtocol::HttpProtobuf)
        );
        assert_eq!(
            resolve(Some("http/json"), Some("grpc")),
            Ok(OtlpProtocol::HttpJson)
        );

        let err = resolve(Some("udp"), Some("grpc")).unwrap_err();
        assert!(err.contains("OTEL_EXPORTER_OTLP_TRACES_PROTOCOL"), "{err}");
        let err = resolve(None, Some("http/xml")).unwrap_err();
        assert!(err.contains("OTEL_EXPORTER_OTLP_PROTOCOL"), "{err}");
    }

    // NFR-OBS-004
    #[tokio::test]
    async fn http_responses_carry_server_timing_and_traceresponse_when_traced() {
        use axum::{Router, body::Body, middleware::from_fn, routing::get};
        use tower::ServiceExt as _;
        use tracing::instrument::WithSubscriber as _;

        global::set_text_map_propagator(TraceContextPropagator::new());
        let provider = SdkTracerProvider::builder().build();
        let tracer = provider.tracer("planrs-test");
        let subscriber =
            tracing_subscriber::registry().with(tracing_opentelemetry::layer().with_tracer(tracer));

        let app = Router::new()
            .route("/api/ping", get(|| async { "ok" }))
            .layer(from_fn(trace_http));

        let incoming_trace = "4bf92f3577b34da6a3ce929d0e0e4736";
        let request = Request::builder()
            .uri("/api/ping")
            .header(
                "traceparent",
                format!("00-{incoming_trace}-00f067aa0ba902b7-01"),
            )
            .body(Body::empty())
            .unwrap();

        let response = app
            .oneshot(request)
            .with_subscriber(subscriber)
            .await
            .unwrap();

        let server_timing = response
            .headers()
            .get(&SERVER_TIMING_HEADER)
            .and_then(|value| value.to_str().ok())
            .expect("Server-Timing header should be set");
        assert!(server_timing.starts_with("app;dur="), "{server_timing}");

        let traceresponse = response
            .headers()
            .get(&TRACERESPONSE_HEADER)
            .and_then(|value| value.to_str().ok())
            .expect("traceresponse header should be set");
        let parts: Vec<&str> = traceresponse.split('-').collect();
        assert_eq!(parts.len(), 4, "{traceresponse}");
        assert_eq!(parts[0], "00");
        assert_eq!(parts[1], incoming_trace);
        assert_eq!(parts[2].len(), 16);
        assert_eq!(parts[3].len(), 2);

        let _ = provider.shutdown();
    }

    #[test]
    fn sqlx_query_spans_nest_under_the_active_tracing_span() {
        use std::sync::{Arc, Mutex};

        use opentelemetry::Context;
        use opentelemetry_sdk::error::OTelSdkResult;
        use opentelemetry_sdk::trace::{Span as SdkSpan, SpanData, SpanProcessor};

        #[derive(Clone, Debug, Default)]
        struct CollectingProcessor {
            spans: Arc<Mutex<Vec<SpanData>>>,
        }

        impl SpanProcessor for CollectingProcessor {
            fn on_start(&self, _span: &mut SdkSpan, _cx: &Context) {}

            fn on_end(&self, span: SpanData) {
                self.spans.lock().unwrap().push(span);
            }

            fn force_flush(&self) -> OTelSdkResult {
                Ok(())
            }

            fn shutdown_with_timeout(&self, _timeout: Duration) -> OTelSdkResult {
                Ok(())
            }
        }

        struct VecWriter(Arc<Mutex<Vec<u8>>>);
        impl std::io::Write for VecWriter {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }

        let collector = CollectingProcessor::default();
        let provider = SdkTracerProvider::builder()
            .with_span_processor(collector.clone())
            .build();
        let tracer = provider.tracer("planrs-test");
        let dispatch = Arc::new(OnceLock::new());
        let logged = Arc::new(Mutex::new(Vec::<u8>::new()));
        let make_writer = {
            let logged = Arc::clone(&logged);
            move || -> VecWriter { VecWriter(Arc::clone(&logged)) }
        };

        let subscriber = tracing_subscriber::registry()
            .with(tracing_opentelemetry::layer().with_tracer(tracer.clone()))
            .with(SqlxQuerySpans::with_dispatch(tracer, Arc::clone(&dispatch)))
            .with(
                tracing_subscriber::fmt::layer()
                    .with_ansi(false)
                    .with_writer(make_writer)
                    .event_format(TraceContextFormat::with_dispatch(dispatch)),
            );

        let _guard = tracing::subscriber::set_default(subscriber);
        {
            let root = info_span!("http.server.request");
            let _root_entered = root.enter();
            let parent = info_span!("list_subjects_relations");
            let _entered = parent.enter();
            tracing::event!(
                target: "sqlx::query",
                tracing::Level::DEBUG,
                summary = "SELECT access_relations",
                "db.statement" = "SELECT subject_id FROM access_relations",
                elapsed_secs = 0.0015_f64,
                rows_returned = 20_u64,
            );
        }
        let _ = provider.shutdown();

        let spans = collector.spans.lock().unwrap();
        let root = spans
            .iter()
            .find(|span| span.name == "http.server.request")
            .expect("root span exported");
        let parent = spans
            .iter()
            .find(|span| span.name == "list_subjects_relations")
            .expect("parent span exported");
        let query = spans
            .iter()
            .find(|span| span.name == "db.query")
            .expect("db.query span exported");
        assert_eq!(
            query.span_context.trace_id(),
            root.span_context.trace_id(),
            "db.query should share the active trace_id"
        );
        assert_eq!(
            query.parent_span_id,
            parent.span_context.span_id(),
            "db.query should be a direct child of the active span"
        );
        let output = String::from_utf8(logged.lock().unwrap().clone()).unwrap();
        let expected_prefix = format!(
            "trace_id={} span_id={} ",
            root.span_context.trace_id(),
            parent.span_context.span_id()
        );
        assert!(
            output.contains(&expected_prefix),
            "formatted logs should include active trace/span ids, got: {output:?}"
        );
    }
}
