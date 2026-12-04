//! The test plugin of `crates/planrs-plugins` (DR-0072). Each function
//! exercises one thing the runtime must do: carry every type, read
//! settings, stop a loop, stop a memory hog, send requests through the
//! guard, keep storage, and capture logs and output.

wit_bindgen::generate!({
    world: "plugin",
    path: "wit",
    generate_all,
});

use std::sync::atomic::{AtomicU32, Ordering};

use exports::planrs_test::fixture::{commands, queries};
use planrs::plugin::log::Level;
use planrs::plugin::{config, http, log, storage};

struct Fixture;

impl queries::Guest for Fixture {
    fn echo(value: queries::Everything) -> queries::Everything {
        value
    }

    fn setting(key: String) -> Option<String> {
        config::get(&key).map(|value| match value {
            config::Value::Text(text) => text,
            config::Value::Integer(number) => format!("integer {number}"),
            config::Value::Number(number) => format!("number {number}"),
            config::Value::Boolean(flag) => format!("boolean {flag}"),
            config::Value::Texts(texts) => format!("texts {}", texts.join(",")),
        })
    }

    fn spin() -> i64 {
        let mut count: i64 = 0;
        loop {
            count = std::hint::black_box(count.wrapping_add(1));
        }
    }

    fn hog(mib: u32) -> u64 {
        let mut kept: Vec<Vec<u8>> = Vec::new();
        let mut sum = 0_u64;
        for index in 0..mib {
            let block = vec![(index % 251) as u8 + 1; 1024 * 1024];
            sum += u64::from(block[block.len() - 1]);
            kept.push(block);
        }
        std::hint::black_box(&kept);
        sum
    }

    fn fetch(url: String) -> Result<u16, String> {
        send(&url).map_err(describe)
    }

    fn fetch_many(url: String, times: u8) -> Vec<String> {
        (0..times)
            .map(|_| match send(&url) {
                Ok(status) => status.to_string(),
                Err(error) => describe(error),
            })
            .collect()
    }

    fn stored(key: String) -> Option<String> {
        storage::get(&key).map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
    }

    fn parse(data: String) -> String {
        data
    }

    fn chatter(lines: u32, length: u32) -> u32 {
        let line = "x".repeat(length as usize);
        for _ in 0..lines {
            log::log(Level::Info, &line);
        }
        lines
    }

    fn leak() -> Result<String, String> {
        let Some(config::Value::Text(token)) = config::get("token") else {
            return Ok("no token".to_owned());
        };
        log::log(Level::Info, &format!("the token is {token}"));
        println!("token={token}");
        Err(format!("failed with {token}"))
    }

    fn maybe(flag: bool) -> Option<i64> {
        flag.then_some(42)
    }

    fn calls() -> u32 {
        CALLS.fetch_add(1, Ordering::Relaxed) + 1
    }
}

/// Calls this instance has had: always 1 when each call has a new one.
static CALLS: AtomicU32 = AtomicU32::new(0);

impl commands::Guest for Fixture {
    fn put(key: String, value: String) -> Result<(), String> {
        storage::set(&key, value.as_bytes())
            .map_err(|full| format!("quota-exceeded: {} of {}", full.used, full.limit))
    }

    fn count() -> i64 {
        let count = storage::get("count")
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .and_then(|text| text.parse::<i64>().ok())
            .unwrap_or(0)
            + 1;
        let _ = storage::set("count", count.to_string().as_bytes());
        count
    }

    fn shout(text: String) {
        println!("{text}");
        eprintln!("{text}!");
    }

    fn fail(message: String) -> Result<i64, String> {
        let _ = storage::set("failed", message.as_bytes());
        Err(message)
    }
}

export!(Fixture);

/// Sends a GET to `url` with headers the host must drop beside one it keeps.
fn send(url: &str) -> Result<u16, http::Error> {
    let header = |name: &str, value: &str| http::Header {
        name: name.to_owned(),
        value: value.to_owned(),
    };
    http::send(&http::Request {
        method: http::Method::Get,
        url: url.to_owned(),
        headers: vec![
            header("x-fixture", "yes"),
            header("host", "evil.example.com"),
            header("proxy-authorization", "Basic eA=="),
            header("connection", "close"),
            header("content-length", "5"),
            header("transfer-encoding", "chunked"),
        ],
        body: None,
    })
    .map(|response| response.status)
}

fn describe(error: http::Error) -> String {
    match error {
        http::Error::Denied(why) => format!("denied: {why}"),
        http::Error::Timeout => "timeout".to_owned(),
        http::Error::TooLarge => "too-large".to_owned(),
        http::Error::TooManyRequests => "too-many-requests".to_owned(),
        http::Error::Failed(why) => format!("failed: {why}"),
    }
}
