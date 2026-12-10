//! Deterministic background test fixture plugin (DR-0093).

wit_bindgen::generate!({
    world: "plugin",
    path: "wit",
    generate_all,
});

use exports::planrs_test::fixture_background::background::Guest as BackgroundGuest;
use exports::planrs_test::fixture_background::queries::Guest as QueriesGuest;
use planrs::plugin::log::Level;
use planrs::plugin::{background, config, http, log, storage};
use planrs_test::fixture_background::triggers::{self, Ping};

struct FixtureBackground;

fn text_config(key: &str) -> Option<String> {
    match config::get(key) {
        Some(config::Value::Text(value)) => Some(value),
        _ => None,
    }
}

fn int_config(key: &str, default: i64) -> i64 {
    match config::get(key) {
        Some(config::Value::Integer(value)) => value,
        _ => default,
    }
}

impl QueriesGuest for FixtureBackground {
    fn stored(key: String) -> Option<String> {
        storage::get(&key).and_then(|bytes| String::from_utf8(bytes).ok())
    }

    fn try_sleep() -> bool {
        background::sleep(10)
    }

    fn try_emit() {
        triggers::heartbeat();
    }

    fn try_subscriptions() -> u32 {
        u32::try_from(background::subscriptions().len()).unwrap_or(u32::MAX)
    }
}

impl BackgroundGuest for FixtureBackground {
    fn run() -> Result<(), String> {
        let mode = text_config("mode").unwrap_or_else(|| "normal".to_owned());
        let sleep_ms = u64::try_from(int_config("sleep_ms", 50).max(0)).unwrap_or(50);
        match mode.as_str() {
            "normal" => {
                let mut seq: i64 = storage::get("seq")
                    .and_then(|bytes| String::from_utf8(bytes).ok())
                    .and_then(|text| text.parse::<i64>().ok())
                    .unwrap_or(0);
                loop {
                    if background::is_stopping() {
                        return Ok(());
                    }
                    seq += 1;
                    let _ = storage::set("seq", seq.to_string().as_bytes());
                    log::log(Level::Info, &format!("background tick {seq}"));
                    triggers::pinged(&Ping {
                        seq,
                        note: format!("tick-{seq}"),
                        healthy: seq % 2 == 1,
                    });
                    triggers::heartbeat();
                    if !background::sleep(sleep_ms) {
                        return Ok(());
                    }
                }
            }
            "runaway" => {
                let mut total: u64 = 0;
                loop {
                    total = total.wrapping_add(1);
                    std::hint::black_box(total);
                }
            }
            "memory_hog" => {
                let mut buf = vec![0_u8; 32 * 1024 * 1024];
                for byte in buf.iter_mut().step_by(4096) {
                    *byte = 1;
                }
                std::hint::black_box(&buf);
                Ok(())
            }
            "flood_http" => {
                let url = text_config("target")
                    .unwrap_or_else(|| "https://api.example.com/ping".to_owned());
                let mut results = Vec::new();
                for _ in 0..6 {
                    let outcome = match http::send(&http::Request {
                        method: http::Method::Get,
                        url: url.clone(),
                        headers: Vec::new(),
                        body: None,
                    }) {
                        Ok(res) => res.status.to_string(),
                        Err(http::Error::TooManyRequests) => "too_many_requests".to_owned(),
                        Err(http::Error::Denied(_)) => "denied".to_owned(),
                        Err(http::Error::Timeout) => "timeout".to_owned(),
                        Err(http::Error::TooLarge) => "too_large".to_owned(),
                        Err(http::Error::Failed(_)) => "failed".to_owned(),
                    };
                    results.push(outcome);
                }
                let _ = storage::set("http_results", results.join(",").as_bytes());
                Ok(())
            }
            "flood_events" => {
                for seq in 1..=6 {
                    triggers::pinged(&Ping {
                        seq,
                        note: format!("burst-{seq}"),
                        healthy: true,
                    });
                }
                Ok(())
            }
            "oversized_event" => {
                triggers::pinged(&Ping {
                    seq: 1,
                    note: "x".repeat(70 * 1024),
                    healthy: false,
                });
                Ok(())
            }
            "storage_quota" => {
                let big = vec![b'a'; 1024];
                let status = match storage::set("huge", &big) {
                    Ok(()) => "ok".to_owned(),
                    Err(quota) => format!("quota:{}/{}", quota.used, quota.limit),
                };
                let _ = storage::set("quota_result", status.as_bytes());
                Ok(())
            }
            "log_secret" => {
                let secret = text_config("secret").unwrap_or_else(|| "s3cr3t".to_owned());
                log::log(Level::Warn, &format!("log leak {secret}"));
                println!("stdout leak {secret}");
                eprintln!("stderr leak {secret}");
                Err(format!("error leak {secret}"))
            }
            "crash" => Err("intentional crash".to_owned()),
            "complete" => {
                triggers::pinged(&Ping {
                    seq: 1,
                    note: "done".to_owned(),
                    healthy: true,
                });
                Ok(())
            }
            "zero_sleep" => {
                let mut count: i64 = 0;
                for _ in 0..3 {
                    count += 1;
                    let _ = storage::set("zero_sleeps", count.to_string().as_bytes());
                    if !background::sleep(0) {
                        return Ok(());
                    }
                }
                Ok(())
            }
            other => Err(format!("unknown mode: {other}")),
        }
    }
}

export!(FixtureBackground);
