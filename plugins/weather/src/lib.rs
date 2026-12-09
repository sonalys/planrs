//! An example planrs plugin (DR-0072): the weather at a place, from
//! Open-Meteo. It reads its settings (`units`, `cache_minutes`, and an
//! optional `api_key`), keeps recent answers in the installation's storage,
//! writes a line to its log for each request, and asks Open-Meteo through the
//! host's `http` interface, which only reaches the destinations an
//! administrator allowed.

use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value as Json;

wit_bindgen::generate!({
    world: "plugin",
    path: "wit",
    generate_all,
});

use exports::planrs_examples::weather::queries::{Conditions, Day, Guest};
use planrs::plugin::log::Level;
use planrs::plugin::types::Place;
use planrs::plugin::{config, http, log, storage};

struct Weather;

impl Guest for Weather {
    fn current(at: Place) -> Result<Conditions, String> {
        check_place(&at)?;
        let settings = Settings::read();
        let answer = ask(
            "current",
            &at,
            &settings,
            "current=temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m,is_day",
        )?;
        let now = &answer["current"];
        let code = integer(&now["weather_code"]);
        let is_day = integer(&now["is_day"]) == 1;
        let (summary, icon) = describe(code, is_day);
        Ok(Conditions {
            temperature: number(&now["temperature_2m"]),
            feels_like: number(&now["apparent_temperature"]),
            humidity: integer(&now["relative_humidity_2m"]),
            precipitation: number(&now["precipitation"]),
            wind_speed: number(&now["wind_speed_10m"]),
            code,
            summary: summary.to_owned(),
            icon: icon.to_owned(),
            is_day,
            observed_at: integer(&now["time"]).saturating_mul(1000),
        })
    }

    fn forecast(at: Place, days: u8) -> Result<Vec<Day>, String> {
        check_place(&at)?;
        if !(1..=16).contains(&days) {
            return Err(format!("A forecast is 1 to 16 days, not {days}."));
        }
        let settings = Settings::read();
        let answer = ask(
            &format!("forecast{days}"),
            &at,
            &settings,
            &format!(
                "daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset&forecast_days={days}"
            ),
        )?;
        let daily = &answer["daily"];
        let dates = daily["time"].as_array().cloned().unwrap_or_default();
        Ok(dates
            .iter()
            .enumerate()
            .map(|(index, date)| {
                let code = integer(&daily["weather_code"][index]);
                let (summary, icon) = describe(code, true);
                Day {
                    date: integer(date).saturating_mul(1000),
                    high: number(&daily["temperature_2m_max"][index]),
                    low: number(&daily["temperature_2m_min"][index]),
                    rain_chance: integer(&daily["precipitation_probability_max"][index]),
                    code,
                    summary: summary.to_owned(),
                    icon: icon.to_owned(),
                    sunrise: integer(&daily["sunrise"][index]).saturating_mul(1000),
                    sunset: integer(&daily["sunset"][index]).saturating_mul(1000),
                }
            })
            .collect())
    }

    fn location(name: String) -> Result<Place, String> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err("Enter a place name to look up.".to_owned());
        }
        let settings = Settings::read();
        let answer = ask_location(trimmed, &settings)?;
        let Some(first) = answer["results"].as_array().and_then(|list| list.first()) else {
            return Err(format!("No place matched \"{trimmed}\"."));
        };
        let (Some(lat), Some(lng)) = (first["latitude"].as_f64(), first["longitude"].as_f64())
        else {
            return Err(format!(
                "Open-Meteo returned no coordinates for \"{trimmed}\"."
            ));
        };
        let place = Place { lat, lng };
        check_place(&place)?;
        Ok(place)
    }
}

export!(Weather);

/// The installation's settings, as the manifest declares them.
struct Settings {
    imperial: bool,
    cache_millis: i64,
    api_key: Option<String>,
}

impl Settings {
    fn read() -> Self {
        let imperial =
            matches!(config::get("units"), Some(config::Value::Text(units)) if units == "imperial");
        let cache_minutes = match config::get("cache_minutes") {
            Some(config::Value::Integer(minutes)) => minutes.clamp(0, 120),
            _ => 10,
        };
        let api_key = match config::get("api_key") {
            Some(config::Value::Text(key)) if !key.trim().is_empty() => Some(key.trim().to_owned()),
            _ => None,
        };
        Self {
            imperial,
            cache_millis: cache_minutes * 60_000,
            api_key,
        }
    }

    fn units(&self) -> &'static str {
        if self.imperial { "imperial" } else { "metric" }
    }
}

fn check_place(at: &Place) -> Result<(), String> {
    if !(at.lat.is_finite() && at.lng.is_finite()) {
        return Err("The place has no coordinates.".to_owned());
    }
    if !(-90.0..=90.0).contains(&at.lat) || !(-180.0..=180.0).contains(&at.lng) {
        return Err(format!("{}, {} is not a place on Earth.", at.lat, at.lng));
    }
    Ok(())
}

/// An answer kept in the installation's storage.
#[derive(Serialize, Deserialize)]
struct Stored {
    at: i64,
    body: String,
}

/// Open-Meteo's answer for `query` at `at`: a stored one younger than the
/// settings allow, or a new one, which is then stored.
fn ask(kind: &str, at: &Place, settings: &Settings, query: &str) -> Result<Json, String> {
    let key = format!("{kind}:{:.3},{:.3}:{}", at.lat, at.lng, settings.units());
    let now = now_millis();
    if settings.cache_millis > 0
        && let Some(bytes) = storage::get(&key)
        && let Ok(stored) = serde_json::from_slice::<Stored>(&bytes)
        && now.saturating_sub(stored.at) < settings.cache_millis
        && let Ok(answer) = serde_json::from_str(&stored.body)
    {
        log::log(Level::Debug, &format!("{key}: read the stored answer"));
        return Ok(answer);
    }

    let host = if settings.api_key.is_some() {
        "https://customer-api.open-meteo.com"
    } else {
        "https://api.open-meteo.com"
    };
    let mut url = format!(
        "{host}/v1/forecast?latitude={:.4}&longitude={:.4}&timezone=UTC&timeformat=unixtime&{query}",
        at.lat, at.lng
    );
    if settings.imperial {
        url.push_str("&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch");
    }
    if let Some(api_key) = &settings.api_key {
        url.push_str("&apikey=");
        url.push_str(&percent_encode(api_key));
    }

    let response = http::send(&http::Request {
        method: http::Method::Get,
        url,
        headers: vec![http::Header {
            name: "accept".to_owned(),
            value: "application/json".to_owned(),
        }],
        body: None,
    })
    .map_err(|error| {
        let message = match error {
            http::Error::Denied(why) => format!("Open-Meteo is not allowed: {why}"),
            http::Error::Timeout => "Open-Meteo did not answer in time.".to_owned(),
            http::Error::TooLarge => "Open-Meteo's answer is too large.".to_owned(),
            http::Error::TooManyRequests => "Too many requests in one call.".to_owned(),
            http::Error::Failed(why) => format!("Open-Meteo could not be reached: {why}"),
        };
        log::log(Level::Warn, &message);
        message
    })?;

    let body = String::from_utf8(response.body)
        .map_err(|_| "Open-Meteo answered with something that is not text.".to_owned())?;
    let answer: Json = serde_json::from_str(&body).map_err(|_| {
        format!(
            "Open-Meteo answered {} with something that is not JSON.",
            response.status
        )
    })?;
    if response.status != 200 {
        let reason = answer["reason"].as_str().map_or_else(
            || format!("Open-Meteo answered {}.", response.status),
            str::to_owned,
        );
        log::log(
            Level::Warn,
            &format!("{kind} at {:.3}, {:.3}: {reason}", at.lat, at.lng),
        );
        return Err(reason);
    }
    log::log(
        Level::Info,
        &format!(
            "Asked Open-Meteo for the {kind} at {:.3}, {:.3} ({})",
            at.lat,
            at.lng,
            settings.units()
        ),
    );

    if settings.cache_millis > 0 {
        keep(&key, &Stored { at: now, body }, now, settings.cache_millis);
    }
    Ok(answer)
}

/// Open-Meteo's geocoding answer for `name`: a stored one younger than the
/// settings allow, or a fresh request, which is then stored.
fn ask_location(name: &str, settings: &Settings) -> Result<Json, String> {
    let key = format!("location:{}", name.to_lowercase());
    let now = now_millis();
    if settings.cache_millis > 0
        && let Some(bytes) = storage::get(&key)
        && let Ok(stored) = serde_json::from_slice::<Stored>(&bytes)
        && now.saturating_sub(stored.at) < settings.cache_millis
        && let Ok(answer) = serde_json::from_str(&stored.body)
    {
        log::log(Level::Debug, &format!("{key}: read the stored answer"));
        return Ok(answer);
    }

    let host = if settings.api_key.is_some() {
        "https://customer-geocoding-api.open-meteo.com"
    } else {
        "https://geocoding-api.open-meteo.com"
    };
    let mut url = format!(
        "{host}/v1/search?name={}&count=1&format=json",
        percent_encode(name)
    );
    if let Some(api_key) = &settings.api_key {
        url.push_str("&apikey=");
        url.push_str(&percent_encode(api_key));
    }

    let response = http::send(&http::Request {
        method: http::Method::Get,
        url,
        headers: vec![http::Header {
            name: "accept".to_owned(),
            value: "application/json".to_owned(),
        }],
        body: None,
    })
    .map_err(|error| {
        let message = match error {
            http::Error::Denied(why) => format!("Open-Meteo geocoding is not allowed: {why}"),
            http::Error::Timeout => "Open-Meteo geocoding did not answer in time.".to_owned(),
            http::Error::TooLarge => "Open-Meteo geocoding answer is too large.".to_owned(),
            http::Error::TooManyRequests => "Too many requests in one call.".to_owned(),
            http::Error::Failed(why) => format!("Open-Meteo geocoding could not be reached: {why}"),
        };
        log::log(Level::Warn, &message);
        message
    })?;

    let body = String::from_utf8(response.body)
        .map_err(|_| "Open-Meteo geocoding answered with something that is not text.".to_owned())?;
    let answer: Json = serde_json::from_str(&body).map_err(|_| {
        format!(
            "Open-Meteo geocoding answered {} with something that is not JSON.",
            response.status
        )
    })?;
    if response.status != 200 {
        let reason = answer["reason"].as_str().map_or_else(
            || format!("Open-Meteo geocoding answered {}.", response.status),
            str::to_owned,
        );
        log::log(Level::Warn, &format!("location \"{name}\": {reason}"));
        return Err(reason);
    }
    log::log(
        Level::Info,
        &format!("Asked Open-Meteo geocoding for \"{name}\""),
    );

    if settings.cache_millis > 0
        && answer["results"]
            .as_array()
            .is_some_and(|list| !list.is_empty())
    {
        keep(&key, &Stored { at: now, body }, now, settings.cache_millis);
    }
    Ok(answer)
}

/// Stores an answer, first making room by removing answers too old to use,
/// then every answer, when the store is full.
fn keep(key: &str, stored: &Stored, now: i64, cache_millis: i64) {
    let Ok(bytes) = serde_json::to_vec(stored) else {
        return;
    };
    if storage::set(key, &bytes).is_ok() {
        return;
    }
    for old in storage::keys() {
        let expired = storage::get(&old)
            .and_then(|bytes| serde_json::from_slice::<Stored>(&bytes).ok())
            .is_none_or(|kept| now.saturating_sub(kept.at) >= cache_millis);
        if expired {
            storage::remove(&old);
        }
    }
    if storage::set(key, &bytes).is_ok() {
        return;
    }
    for old in storage::keys() {
        storage::remove(&old);
    }
    if let Err(full) = storage::set(key, &bytes) {
        log::log(
            Level::Warn,
            &format!(
                "An answer of {} bytes does not fit the {} bytes of storage.",
                bytes.len(),
                full.limit
            ),
        );
    }
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| {
            i64::try_from(since.as_millis()).unwrap_or(i64::MAX)
        })
}

fn number(value: &Json) -> f64 {
    value.as_f64().unwrap_or(0.0)
}

fn integer(value: &Json) -> i64 {
    value
        .as_i64()
        .or_else(|| value.as_f64().map(|number| number.round() as i64))
        .unwrap_or(0)
}

fn percent_encode(text: &str) -> String {
    text.bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                char::from(byte).to_string()
            }
            _ => format!("%{byte:02X}"),
        })
        .collect()
}

/// The WMO weather code in words, and as an emoji.
fn describe(code: i64, is_day: bool) -> (&'static str, &'static str) {
    match code {
        0 if is_day => ("Clear sky", "☀️"),
        0 => ("Clear sky", "🌙"),
        1 => ("Mainly clear", "🌤️"),
        2 => ("Partly cloudy", "⛅"),
        3 => ("Overcast", "☁️"),
        45 => ("Fog", "🌫️"),
        48 => ("Freezing fog", "🌫️"),
        51 => ("Light drizzle", "🌦️"),
        53 => ("Drizzle", "🌦️"),
        55 => ("Dense drizzle", "🌧️"),
        56 | 57 => ("Freezing drizzle", "🌧️"),
        61 => ("Light rain", "🌦️"),
        63 => ("Rain", "🌧️"),
        65 => ("Heavy rain", "🌧️"),
        66 | 67 => ("Freezing rain", "🌧️"),
        71 => ("Light snow", "🌨️"),
        73 => ("Snow", "🌨️"),
        75 => ("Heavy snow", "❄️"),
        77 => ("Snow grains", "🌨️"),
        80 => ("Light showers", "🌦️"),
        81 => ("Showers", "🌧️"),
        82 => ("Violent showers", "⛈️"),
        85 | 86 => ("Snow showers", "🌨️"),
        95 => ("Thunderstorm", "⛈️"),
        96 | 99 => ("Thunderstorm with hail", "⛈️"),
        _ => ("Unknown weather", "❔"),
    }
}
