//! Example planrs plugin (DR-0093, FR-PLUGIN-098): HTTP Healthcheck Monitor.
//!
//! Runs a single persistent background activity that periodically probes
//! configured HTTP/HTTPS endpoints, persists their latest statuses in plugin
//! storage, and emits typed `health_changed`, `became_unhealthy`, and
//! `became_healthy` triggers whenever an endpoint transitions between healthy
//! and unhealthy.

use std::collections::{BTreeMap, BTreeSet};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

wit_bindgen::generate!({
    world: "plugin",
    path: "wit",
    generate_all,
});

use exports::planrs::plugin::validation::{Guest as ValidationGuest, SettingProblem};
use exports::planrs_examples::healthcheck::background::Guest as BackgroundGuest;
use exports::planrs_examples::healthcheck::queries::{Guest as QueriesGuest, TargetStatus};
use planrs::plugin::log::Level;
use planrs::plugin::{background, config, http, log, storage};
use planrs_examples::healthcheck::triggers::{self, HealthChange};

const STATE_KEY: &str = "healthcheck:state:v1";

struct Healthcheck;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredTarget {
    target: String,
    healthy: bool,
    status_code: i64,
    latency_ms: i64,
    error: String,
    consecutive_failures: i64,
    checked_at: i64,
}

impl From<StoredTarget> for TargetStatus {
    fn from(value: StoredTarget) -> Self {
        Self {
            target: value.target,
            healthy: value.healthy,
            status_code: value.status_code,
            latency_ms: value.latency_ms,
            error: value.error,
            consecutive_failures: value.consecutive_failures,
            checked_at: value.checked_at,
        }
    }
}

struct Settings {
    interval_ms: u64,
    failure_threshold: i64,
    expected_statuses: Vec<u16>,
}

#[derive(Deserialize)]
struct TargetSubscriptionInput {
    target: String,
}

fn parse_expected_statuses(raw: &str) -> Result<Vec<u16>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Enter at least one HTTP status code (e.g. 200 or 200, 204).".to_owned());
    }
    let mut codes = Vec::new();
    for segment in trimmed.split(',') {
        let token = segment.trim();
        if token.is_empty() {
            return Err("Remove empty entries between commas (e.g. 200, 204).".to_owned());
        }
        let code = token.parse::<u16>().ok().filter(|code| (100..=599).contains(code));
        let Some(code) = code else {
            return Err(format!(
                "Invalid HTTP status code \"{token}\": enter whole numbers between 100 and 599 separated by commas."
            ));
        };
        if !codes.contains(&code) {
            codes.push(code);
        }
    }
    Ok(codes)
}

fn format_statuses(statuses: &[u16]) -> String {
    statuses
        .iter()
        .map(u16::to_string)
        .collect::<Vec<_>>()
        .join(", ")
}

impl Settings {
    fn read() -> Self {
        let interval_seconds = match config::get("interval_seconds") {
            Some(config::Value::Integer(secs)) => secs.clamp(5, 3600) as u64,
            _ => 30,
        };
        let failure_threshold = match config::get("failure_threshold") {
            Some(config::Value::Integer(threshold)) => threshold.clamp(1, 10),
            _ => 2,
        };
        let expected_statuses = match config::get("expected_status") {
            Some(config::Value::Text(raw)) => {
                parse_expected_statuses(&raw).unwrap_or_else(|_| vec![200])
            }
            _ => vec![200],
        };
        Self {
            interval_ms: interval_seconds.saturating_mul(1000),
            failure_threshold,
            expected_statuses,
        }
    }
}

fn active_targets() -> Vec<String> {
    let mut targets: Vec<String> = Vec::new();
    for sub in background::subscriptions() {
        if let Ok(input) = serde_json::from_str::<TargetSubscriptionInput>(&sub.inputs_json) {
            let trimmed = input.target.trim();
            if !trimmed.is_empty() && !targets.iter().any(|existing| existing == trimmed) {
                targets.push(trimmed.to_owned());
            }
        }
    }
    targets
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| {
            i64::try_from(duration.as_millis()).unwrap_or(i64::MAX)
        })
}

fn load_state() -> BTreeMap<String, StoredTarget> {
    storage::get(STATE_KEY)
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn save_state(state: &BTreeMap<String, StoredTarget>) {
    let Ok(bytes) = serde_json::to_vec(state) else {
        return;
    };
    if let Err(quota) = storage::set(STATE_KEY, &bytes) {
        log::log(
            Level::Warn,
            &format!(
                "Could not persist healthcheck state ({} / {} bytes used).",
                quota.used, quota.limit
            ),
        );
    }
}

struct ProbeOutcome {
    ok: bool,
    status_code: i64,
    latency_ms: i64,
    error: String,
    checked_at: i64,
}

fn probe(target: &str, expected_statuses: &[u16]) -> ProbeOutcome {
    let started = Instant::now();
    let request = http::Request {
        method: http::Method::Get,
        url: target.to_owned(),
        headers: vec![http::Header {
            name: "user-agent".to_owned(),
            value: "planrs-healthcheck/0.1.0".to_owned(),
        }],
        body: None,
    };
    let response = http::send(&request);
    let latency_ms = i64::try_from(started.elapsed().as_millis()).unwrap_or(i64::MAX);
    let checked_at = now_millis();
    match response {
        Ok(res) if expected_statuses.contains(&res.status) => ProbeOutcome {
            ok: true,
            status_code: i64::from(res.status),
            latency_ms,
            error: String::new(),
            checked_at,
        },
        Ok(res) => ProbeOutcome {
            ok: false,
            status_code: i64::from(res.status),
            latency_ms,
            error: format!(
                "Expected HTTP {}, got HTTP {}",
                format_statuses(expected_statuses),
                res.status
            ),
            checked_at,
        },
        Err(http::Error::Denied(reason)) => ProbeOutcome {
            ok: false,
            status_code: 0,
            latency_ms,
            error: format!("Request denied by sandbox grant: {reason}"),
            checked_at,
        },
        Err(http::Error::Timeout) => ProbeOutcome {
            ok: false,
            status_code: 0,
            latency_ms,
            error: "Request timed out".to_owned(),
            checked_at,
        },
        Err(http::Error::TooLarge) => ProbeOutcome {
            ok: false,
            status_code: 0,
            latency_ms,
            error: "Response body exceeded plugin limit".to_owned(),
            checked_at,
        },
        Err(http::Error::TooManyRequests) => ProbeOutcome {
            ok: false,
            status_code: 0,
            latency_ms,
            error: "Background HTTP request rate limit reached".to_owned(),
            checked_at,
        },
        Err(http::Error::Failed(reason)) => ProbeOutcome {
            ok: false,
            status_code: 0,
            latency_ms,
            error: format!("Request failed: {reason}"),
            checked_at,
        },
    }
}

impl ValidationGuest for Healthcheck {
    fn validate_settings() -> Vec<SettingProblem> {
        let raw = match config::get("expected_status") {
            Some(config::Value::Text(text)) => text,
            Some(_) => {
                return vec![SettingProblem {
                    key: "expected_status".to_owned(),
                    message: "Expected HTTP status codes must be text.".to_owned(),
                }];
            }
            None => "200".to_owned(),
        };
        match parse_expected_statuses(&raw) {
            Ok(_) => Vec::new(),
            Err(message) => vec![SettingProblem {
                key: "expected_status".to_owned(),
                message,
            }],
        }
    }
}

impl QueriesGuest for Healthcheck {
    fn latest() -> Vec<TargetStatus> {
        load_state().into_values().map(TargetStatus::from).collect()
    }

    fn check_now(target: String) -> Result<TargetStatus, String> {
        let trimmed = target.trim();
        if trimmed.is_empty() {
            return Err("Provide an endpoint URL to check.".to_owned());
        }
        let settings = Settings::read();
        let outcome = probe(trimmed, &settings.expected_statuses);
        Ok(TargetStatus {
            target: trimmed.to_owned(),
            healthy: outcome.ok,
            status_code: outcome.status_code,
            latency_ms: outcome.latency_ms,
            error: outcome.error,
            consecutive_failures: if outcome.ok { 0 } else { 1 },
            checked_at: outcome.checked_at,
        })
    }
}

impl BackgroundGuest for Healthcheck {
    fn run() -> Result<(), String> {
        let settings = Settings::read();
        log::log(
            Level::Info,
            &format!(
                "Healthcheck monitor started (interval {} s, expected HTTP {}, failure threshold {}).",
                settings.interval_ms / 1000,
                format_statuses(&settings.expected_statuses),
                settings.failure_threshold,
            ),
        );

        let mut state = load_state();
        let mut active_set: BTreeSet<String> = BTreeSet::new();
        let mut logged_idle = false;

        loop {
            if background::is_stopping() {
                return Ok(());
            }
            let targets = active_targets();
            // Drop endpoints that are no longer subscribed so `latest()` stays clean.
            state.retain(|url, _| targets.iter().any(|target| target == url));
            active_set.retain(|url| targets.iter().any(|target| target == url));

            if targets.is_empty() {
                if !logged_idle {
                    log::log(
                        Level::Info,
                        "Waiting for automations to subscribe an endpoint URL via trigger target input.",
                    );
                    logged_idle = true;
                }
                save_state(&state);
                if !background::sleep(settings.interval_ms) {
                    return Ok(());
                }
                continue;
            }
            logged_idle = false;
            for target in &targets {
                if active_set.insert(target.clone()) {
                    log::log(Level::Info, &format!("Monitoring endpoint {target}."));
                }
            }

            for target in &targets {
                if background::is_stopping() {
                    return Ok(());
                }
                let outcome = probe(target, &settings.expected_statuses);
                let previous = state.get(target).cloned();
                let previous_healthy = previous.as_ref().map_or(true, |prev| prev.healthy);
                let consecutive_failures = if outcome.ok {
                    0
                } else {
                    previous
                        .as_ref()
                        .map_or(0, |prev| prev.consecutive_failures)
                        .saturating_add(1)
                };
                let next_healthy = if outcome.ok {
                    true
                } else if consecutive_failures >= settings.failure_threshold {
                    false
                } else {
                    previous_healthy
                };

                let record = StoredTarget {
                    target: target.clone(),
                    healthy: next_healthy,
                    status_code: outcome.status_code,
                    latency_ms: outcome.latency_ms,
                    error: outcome.error.clone(),
                    consecutive_failures,
                    checked_at: outcome.checked_at,
                };
                state.insert(target.clone(), record);

                if next_healthy != previous_healthy {
                    let event = HealthChange {
                        target: target.clone(),
                        healthy: next_healthy,
                        previous_healthy,
                        status_code: outcome.status_code,
                        latency_ms: outcome.latency_ms,
                        error: outcome.error.clone(),
                        consecutive_failures,
                        checked_at: outcome.checked_at,
                    };
                    if next_healthy {
                        log::log(
                            Level::Info,
                            &format!(
                                "{target} recovered (HTTP {}, {} ms).",
                                outcome.status_code, outcome.latency_ms
                            ),
                        );
                    } else {
                        log::log(
                            Level::Warn,
                            &format!(
                                "{target} became unhealthy after {consecutive_failures} failure(s): {}",
                                outcome.error
                            ),
                        );
                    }
                    triggers::health_changed(target, &event);
                    if next_healthy {
                        triggers::became_healthy(target, &event);
                    } else {
                        triggers::became_unhealthy(target, &event);
                    }
                }
            }
            save_state(&state);
            if !background::sleep(settings.interval_ms) {
                return Ok(());
            }
        }
    }
}

export!(Healthcheck);
