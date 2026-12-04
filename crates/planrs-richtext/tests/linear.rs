//! NFR-RELIABILITY-032: parsing rich text takes time linear in its size.
//! Each shape is parsed at two sizes sixteen times apart; a parser linear
//! in its input takes about sixteen times longer, a quadratic one 256
//! times. The bound leaves room for timing noise, and the best of several
//! runs is taken.

use std::time::{Duration, Instant};

use planrs_richtext::{Limits, MAX_MARK_NESTING, parse};

fn best(input: &str) -> Duration {
    (0..5)
        .map(|_| {
            let start = Instant::now();
            let parsed = parse(input, Limits::BODY);
            let took = start.elapsed();
            assert!(parsed.is_ok(), "within the size limit");
            took
        })
        .min()
        .unwrap_or_default()
}

fn doc(inner: &str) -> String {
    format!("<rich-text v=\"1\">{inner}</rich-text>")
}

/// The shapes, built with `n` repetitions of their unit.
fn shapes() -> Vec<(&'static str, fn(usize) -> String)> {
    vec![
        ("long text with references", |n| {
            doc(&format!("<p>{}</p>", "a&amp;b &#x263A; ".repeat(n)))
        }),
        ("many sibling blocks", |n| doc(&"<p>x</p>".repeat(n))),
        ("many runs deep down", |n| {
            let depth = Limits::BODY.max_depth - 3;
            doc(&format!(
                "{}<p>{}</p>{}",
                "<quote>".repeat(depth),
                "x<br/>".repeat(n),
                "</quote>".repeat(depth)
            ))
        }),
        ("many runs under many marks", |n| {
            let open: String = (0..MAX_MARK_NESTING)
                .map(|m| format!("<mark:m{m} k=\"v\">"))
                .collect();
            let close: String = (0..MAX_MARK_NESTING)
                .rev()
                .map(|m| format!("</mark:m{m}>"))
                .collect();
            doc(&format!("<p>{open}{}{close}</p>", "x<br/>".repeat(n)))
        }),
        ("many attributes", |n| {
            let attrs: String = (0..n).map(|a| format!(" a{a}=\"1\"")).collect();
            doc(&format!("<p{attrs}>x</p>"))
        }),
        ("malformed at the very end", |n| {
            format!("<rich-text v=\"1\">{}<p>", "<p>x</p>".repeat(n))
        }),
        ("literal text", |n| "plain text ".repeat(n)),
    ]
}

#[test]
fn parsing_takes_time_linear_in_the_input() {
    for (name, build) in shapes() {
        let small = build(700);
        let large = build(700 * 16);
        assert!(
            large.len() <= Limits::BODY.max_bytes,
            "{name}: {} bytes",
            large.len()
        );
        let (small_time, large_time) = (best(&small), best(&large));
        let bound = small_time * 16 * 4 + Duration::from_millis(20);
        assert!(
            large_time <= bound,
            "{name}: {} bytes took {large_time:?}, {} bytes took {small_time:?}",
            large.len(),
            small.len()
        );
    }
}
