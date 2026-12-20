use std::collections::BTreeMap;

use rhai::{Array, Dynamic, Map};
use serde_json::{Value, json};

use super::super::testing::{MIDNIGHT, NOON, fails, run, value};
use super::*;
use crate::dsl::Type;

fn time(text: &str) -> Time {
    parse_time(text).unwrap()
}

#[test]
fn times_are_written_as_dates_at_midnight_else_rfc_3339() {
    assert_eq!(time("2026-12-03").written(), "2026-12-03");
    assert_eq!(
        time("2026-12-03T09:30:00Z").written(),
        "2026-12-03T09:30:00Z"
    );
    assert_eq!(
        time("2026-12-03T09:30:00.5+01:00").written(),
        "2026-12-03T08:30:00.500Z"
    );
    assert_eq!(time("2026-12-03 09:30").written(), "2026-12-03T09:30:00Z");
    for unreadable in ["2026-12-3", "2026-02-30", "2026-12-03 9:30", "soon", ""] {
        assert_eq!(parse_time(unreadable), None, "{unreadable}");
    }
}

#[test]
fn durations_are_written_and_read_as_go_does() {
    for (millis, written) in [
        (0, "0s"),
        (250, "250ms"),
        (1_500, "1.5s"),
        (61_500, "1m1.5s"),
        (90 * MINUTE, "1h30m0s"),
        (36 * HOUR, "36h0m0s"),
        (-90 * MINUTE, "-1h30m0s"),
        (i64::MIN, "-2562047788015h12m55.808s"),
    ] {
        assert_eq!(Duration(millis).written(), written, "{millis}");
    }
    for (text, millis) in [
        ("1h30m", 90 * MINUTE),
        ("45s", 45 * SECOND),
        ("1.5h", 90 * MINUTE),
        ("-1.5s", -1_500),
        ("+2m", 2 * MINUTE),
        ("0", 0),
        ("300ms", 300),
        (".5s", 500),
        ("1.s", SECOND),
        ("1500us", 1),
        ("1µs", 0),
        ("1μs", 0),
        ("2h45m30.5s", 2 * HOUR + 45 * MINUTE + 30_500),
    ] {
        assert_eq!(parse_duration(text), Some(Duration(millis)), "{text}");
    }
    for unreadable in [
        "",
        "1",
        "h",
        "1x",
        "1h-2m",
        "--1s",
        ".s",
        "9999999999h",
        "1e3s",
    ] {
        assert_eq!(parse_duration(unreadable), None, "{unreadable}");
    }
}

#[test]
fn every_layout_token_is_written() {
    let morning = time("2026-12-03T09:05:07.123Z");
    for (layout, written) in [
        ("2006-01-02 15:04:05", "2026-12-03 09:05:07"),
        ("Jan 2, 2006", "Dec 3, 2026"),
        ("Mon Monday January", "Thu Thursday December"),
        ("01 1 02 2 _2", "12 12 03 3  3"),
        ("15 03 3 04 4 05 5", "09 09 9 05 5 07 7"),
        ("PM pm", "AM am"),
        ("06 2006 _2006", "26 2026 _2026"),
        (
            "MST Z07:00 Z0700 Z07 -07:00 -0700 -07",
            "UTC Z Z Z +00:00 +0000 +00",
        ),
        (
            "-070000 -07:00:00 Z070000 Z07:00:00",
            "+000000 +00:00:00 Z Z",
        ),
        (
            "05.000 05,000 .0 .00 .999 .99 .9",
            "07.123 07,123 .1 .12 .123 .12 .1",
        ),
        (".000000", ".123000"),
        ("002 __2", "337 337"),
        ("é 2006 ✓", "é 2026 ✓"),
        ("2006.01.02", "2026.12.03"),
        ("", ""),
    ] {
        assert_eq!(format(morning, layout).unwrap(), written, "{layout}");
    }
    let afternoon = time("2026-12-03T15:00:00Z");
    assert_eq!(format(afternoon, "3PM 3pm").unwrap(), "3PM 3pm");
    assert_eq!(
        format(time("2026-12-03T00:30:00Z"), "3:04PM").unwrap(),
        "12:30AM"
    );
    assert_eq!(format(afternoon, "05.999").unwrap(), "00");
    assert_eq!(
        format(time("2026-12-03T00:00:00.1Z"), ".999").unwrap(),
        ".1"
    );
    assert!(format(morning, &"2006".repeat(33)).is_err());
    assert!(format(morning, &"x".repeat(128)).is_ok());
}

#[test]
fn add_date_overflows_as_go_does() {
    for (from, (years, months, days), to) in [
        ("2026-10-31", (0, 1, 0), "2026-12-01"),
        ("2026-01-31", (0, 1, 0), "2026-03-03"),
        ("2024-02-29", (1, 0, 0), "2025-03-01"),
        ("2024-02-29", (4, 0, 0), "2028-02-29"),
        ("2026-03-31", (0, -1, 0), "2026-03-03"),
        ("2026-12-03", (0, 0, 30), "2027-01-02"),
        ("2026-12-03", (-1, 13, -3), "2026-12-31"),
        ("2026-12-03T09:30:00Z", (0, 0, 1), "2026-12-04T09:30:00Z"),
    ] {
        assert_eq!(
            time(from).add_date(years, months, days).unwrap().written(),
            to,
            "{from} {years} {months} {days}"
        );
    }
    assert!(time("2026-12-03").add_date(i64::MAX, 0, 0).is_err());
    assert!(time("2026-12-03").add_date(0, 0, i64::MAX).is_err());
}

#[test]
fn truncate_and_round_as_go_does() {
    let now = time("2026-12-03T12:00:00Z");
    let day = Duration(DAY);
    assert_eq!(now.to_multiple(day, false).unwrap().written(), "2026-12-03");
    assert_eq!(now.to_multiple(day, true).unwrap().written(), "2026-12-04");
    assert_eq!(
        now.to_multiple(Duration(7 * DAY), false).unwrap().written(),
        "2026-11-30"
    );
    assert_eq!(now.to_multiple(Duration(0), true).unwrap(), now);
    let long = Duration(90 * MINUTE + 30 * SECOND);
    assert_eq!(long.round(Duration(MINUTE)).written(), "1h31m0s");
    assert_eq!(long.truncate(Duration(MINUTE)).written(), "1h30m0s");
    assert_eq!(
        Duration(-90 * SECOND).round(Duration(MINUTE)).written(),
        "-2m0s"
    );
    assert_eq!(
        Duration(-90 * SECOND).truncate(Duration(MINUTE)).written(),
        "-1m0s"
    );
    assert_eq!(
        Duration(i64::MAX).round(Duration(HOUR)),
        Duration(i64::MAX - 775_807)
    );
    assert_eq!(
        Duration(i64::MAX).round(Duration(i64::MAX / 2 + 1)),
        Duration(i64::MAX)
    );
    assert_eq!(
        Duration(i64::MIN).round(Duration(i64::MAX / 2 + 1)),
        Duration(i64::MIN)
    );
    assert_eq!(long.round(Duration(-1)), long);
}

#[test]
fn the_engine_reads_times_as_go_does() {
    for (expression, expected) in [
        ("now.year()", json!(2026)),
        ("now.month()", json!(12)),
        ("now.day()", json!(3)),
        ("now.weekday()", json!(4)),
        ("time.date(2026, 12, 6).weekday()", json!(0)),
        ("now.year_day()", json!(337)),
        ("now.hour()", json!(12)),
        ("now.minute()", json!(0)),
        ("now.second()", json!(0)),
        ("now.unix()", json!(NOON / 1_000)),
        ("now.unix_milli()", json!(NOON)),
        ("time.unix(-1).unix()", json!(-1)),
        ("now.is_zero()", json!(false)),
        ("time.date(1, 1, 1).is_zero()", json!(true)),
        (
            "now.equal(time.parse(\"2026-12-03T13:00:00+01:00\"))",
            json!(true),
        ),
        ("now.after(today) && today.before(now)", json!(true)),
        (
            "today.add(2 * time.day).format(\"2006-01-02\")",
            json!("2026-12-05"),
        ),
        ("now.sub(time.date(2026, 12, 1)).hours()", json!(60.0)),
        ("time.since(today).minutes()", json!(720.0)),
        ("time.till(time.date(2026, 12, 4)).hours()", json!(12.0)),
        (
            "time.date(2026, 12, 3, 9, 30)",
            json!("2026-12-03T09:30:00Z"),
        ),
        ("time.date(2026, 2, 30)", Value::Null),
        ("time.date(2026, 12, 3, 24, 0)", Value::Null),
        ("time.parse(\"x\")", Value::Null),
        ("time.duration(\"x\")", Value::Null),
        ("time.duration(\"1h30m\").minutes() == 90.0", json!(true)),
        ("time.unix(9223372036854775807)", Value::Null),
        ("time.now == now && time.today == today", json!(true)),
        ("time.hour() == time.hour", json!(true)),
        (
            "text(today) + \" \" + now",
            json!("2026-12-03 2026-12-03T12:00:00Z"),
        ),
        ("today.to_string()", json!("2026-12-03")),
        ("(time.hour * 36).to_string()", json!("36h0m0s")),
        ("\"in \" + time.minute * 90", json!("in 1h30m0s")),
        ("time.minute * 90 + \" left\"", json!("1h30m0s left")),
        ("\"2026-12-03\" + time.day", json!("2026-12-04")),
        ("\"2026-12-03\" - time.day", json!("2026-12-02")),
        ("time.day + \"2026-12-03\"", json!("2026-12-04")),
        ("now - \"2026-12-01\" == 60 * time.hour", json!(true)),
        ("\"2026-12-04\" - now == 12 * time.hour", json!(true)),
        ("now - \"garbage\"", Value::Null),
    ] {
        assert_eq!(value(expression), expected, "{expression}");
    }
}

#[test]
fn durations_compute_as_go_does() {
    for (expression, expected) in [
        (
            "time.hour + time.minute == time.duration(\"61m\")",
            json!(true),
        ),
        ("(time.hour - time.minute).minutes()", json!(59.0)),
        ("(-time.hour).hours()", json!(-1.0)),
        ("(-time.hour).abs() == time.hour", json!(true)),
        ("(time.hour * 2).hours()", json!(2.0)),
        ("(2 * time.hour).hours()", json!(2.0)),
        ("(time.hour * 0.5).minutes()", json!(30.0)),
        ("(0.5 * time.hour).minutes()", json!(30.0)),
        ("(time.hour / 4).minutes()", json!(15.0)),
        ("(time.hour / 2.5).minutes()", json!(24.0)),
        ("time.day / time.hour", json!(24.0)),
        ("time.hour.seconds()", json!(3600.0)),
        ("time.second.milliseconds()", json!(1000)),
        (
            "time.hour > time.minute && time.minute <= time.minute",
            json!(true),
        ),
        ("time.hour != time.minute", json!(true)),
        (
            "time.duration(\"1h31m\").truncate(time.hour) == time.hour",
            json!(true),
        ),
        (
            "time.duration(\"1h31m\").round(time.hour).hours()",
            json!(2.0),
        ),
        ("now.truncate(time.day) == today", json!(true)),
        ("now.round(time.day) == today.add(time.day)", json!(true)),
    ] {
        assert_eq!(value(expression), expected, "{expression}");
    }
    for failing in [
        "time.hour / 0",
        "time.hour / 0.0",
        "time.hour / (time.hour - time.hour)",
        "time.hour * 9223372036854775807",
        "time.millisecond * 9223372036854775807 + time.hour",
        "-(time.millisecond * -9223372036854775807 - time.millisecond)",
        "now.add(time.week * 1000000000000)",
        "now.add_date(9223372036854775807, 0, 0)",
        "time.hour * 1.0e300",
        "now.format(\"",
    ] {
        assert!(fails(failing), "{failing}");
    }
}

#[test]
fn times_compare_with_times_and_text() {
    for (expression, expected) in [
        ("today < now", true),
        ("today == time.date(2026, 12, 3)", true),
        ("today != now", true),
        ("today == \"2026-12-03\"", true),
        ("\"2026-12-03\" == today", true),
        ("now > \"2026-12-03\"", true),
        ("now <= \"2026-12-03T12:00:00Z\"", true),
        ("\"2026-12-31\" >= now", true),
        ("today == \"\"", false),
        ("today < \"garbage\"", false),
        ("today != \"garbage\"", true),
        ("today == ()", false),
        ("today < ()", false),
        ("() > today", false),
        ("time.hour < ()", false),
    ] {
        assert_eq!(value(expression), json!(expected), "{expression}");
    }
}

#[test]
fn missing_values_give_nothing_or_no() {
    for (expression, expected) in [
        ("().year()", Value::Null),
        ("year(())", Value::Null),
        ("before((), now)", json!(false)),
        ("now.before(())", json!(false)),
        ("now.equal(\"garbage\")", json!(false)),
        ("is_zero(())", json!(false)),
        ("now.add(())", Value::Null),
        ("add((), time.hour)", Value::Null),
        ("now.sub(())", Value::Null),
        ("format((), \"2006\")", Value::Null),
        ("now.format(())", Value::Null),
        ("add_date((), 1, 2, 3)", Value::Null),
        ("now.add_date(1, (), 3)", Value::Null),
        ("truncate((), time.hour)", Value::Null),
        ("now.round(())", Value::Null),
        ("hours(())", Value::Null),
        ("abs(())", Value::Null),
        ("time.since(())", Value::Null),
        ("time.till(())", Value::Null),
        ("time.date(2026, (), 1)", Value::Null),
        ("time.parse(())", Value::Null),
        ("time.unix(())", Value::Null),
        ("time.duration(())", Value::Null),
        ("now + ()", Value::Null),
        ("() + time.hour", Value::Null),
        ("time.hour * ()", Value::Null),
        ("() / time.hour", Value::Null),
        ("now - ()", Value::Null),
    ] {
        assert_eq!(value(expression), expected, "{expression}");
    }
    for wrong in [
        "now.add(1)",
        "year(1)",
        "time.since(1)",
        "hours(now)",
        "now.format(1)",
    ] {
        assert!(fails(wrong), "{wrong}");
    }
    let wrong = run("time.since([1])", &[]).unwrap_err();
    assert!(wrong.contains("takes a time, not []anything"), "{wrong}");
}

#[test]
fn stored_values_reach_scripts_and_come_back() {
    let date = to_script(&json!("2026-12-01"), &Type::Time).unwrap();
    assert!(date.is::<Time>());
    assert_eq!(from_script(&date).unwrap(), json!("2026-12-01"));
    let moment = to_script(&json!("2026-12-01T09:30:00Z"), &Type::Time).unwrap();
    assert_eq!(from_script(&moment).unwrap(), json!("2026-12-01T09:30:00Z"));
    let text = to_script(&json!("soon"), &Type::Time).unwrap();
    assert_eq!(text.into_string().unwrap(), "soon");
    assert!(to_script(&Value::Null, &Type::Time).unwrap().is_unit());
    assert_eq!(from_script(&Dynamic::UNIT).unwrap(), Value::Null);
    let record = Type::Record {
        fields: BTreeMap::from([
            ("due".to_owned(), Type::Time),
            ("label".to_owned(), Type::String),
        ]),
    };
    let stored = json!({ "due": "2026-12-01", "label": "2026-12-01", "extra": 1 });
    let script = to_script(&stored, &record).unwrap();
    let map = script.clone().cast::<Map>();
    assert!(map["due"].is::<Time>());
    assert!(map["label"].is_string());
    assert_eq!(from_script(&script).unwrap(), stored);
    let dates = Type::list(Some(Type::Time));
    let stored = json!(["2026-12-01", "2026-12-24T18:00:00Z"]);
    let script = to_script(&stored, &dates).unwrap();
    assert!(script.clone().cast::<Array>()[1].is::<Time>());
    assert_eq!(from_script(&script).unwrap(), stored);
    for (stored, ty) in [
        (json!([1, "a", true, null]), Type::Any),
        (json!({ "a": { "b": [1.5] } }), Type::Dict),
        (json!(3), Type::Integer),
    ] {
        assert_eq!(
            from_script(&to_script(&stored, &ty).unwrap()).unwrap(),
            stored
        );
    }
}

#[test]
fn what_cannot_be_stored_says_why() {
    let nested = run("[today, #{ at: now, every: [time.hour] }]", &[]).unwrap();
    let error = from_script(&nested).unwrap_err();
    assert!(error.starts_with("a duration cannot be stored"), "{error}");
    let times = run("[today, #{ at: now }]", &[]).unwrap();
    assert_eq!(
        from_script(&times).unwrap(),
        json!(["2026-12-03", { "at": "2026-12-03T12:00:00Z" }])
    );
    assert!(from_script(&time_package(NOON)).is_err());
    assert_eq!(
        from_script(&Dynamic::from(f64::NAN)).unwrap_err(),
        "is not a finite number"
    );
    assert_eq!(
        from_script(&time_value(MIDNIGHT)).unwrap(),
        json!("2026-12-03")
    );
    assert!(time_value(i64::MAX).is_unit());
    assert!(time_package(i64::MAX).is_unit());
}

#[test]
fn four_digit_year_bounds_and_duration_min_abs_are_consistent() {
    for (expression, expected) in [
        ("time.date(10000, 1, 1)", Value::Null),
        ("time.date(-5, 1, 1)", Value::Null),
        ("time.unix(253402300800)", Value::Null),
        ("time.parse(`${time.date(0, 1, 1)}`)", json!("0000-01-01")),
        (
            "time.parse(`${time.date(9999, 12, 31)}`)",
            json!("9999-12-31"),
        ),
        (
            "abs((-9223372036854775807 - 1) * time.millisecond)",
            Value::Null,
        ),
    ] {
        assert_eq!(value(expression), expected, "{expression}");
    }
    assert!(fails("time.date(9999, 12, 31).add(time.day)"));
    assert!(fails("time.date(0, 1, 1).add(-time.day)"));
}
