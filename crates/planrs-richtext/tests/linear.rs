//! NFR-RELIABILITY-032: parsing rich text takes time linear in its size.
//!
//! Measured without a clock, so it cannot flake: the parser counts its work
//! (every token, every byte it passes over, every frame of its stack it
//! looks at, every mark it copies onto a run, every attribute it types), and
//! each shape is parsed at three sizes. Linear work costs the same per
//! added byte between the small and middle sizes as between the middle and
//! the large one; quadratic work would cost about nine times as much. The
//! work per byte is also bounded outright.

use std::fmt::Write as _;

use planrs_richtext::{Limits, MAX_MARK_NESTING, parse_work};

/// The most work the parser may do per byte of any input.
const WORK_PER_BYTE: usize = 64;

fn doc(inner: &str) -> String {
    format!("<rich-text v=\"1\">{inner}</rich-text>")
}

/// An input built from `n` repetitions of a shape's unit.
type Build = fn(usize) -> String;

fn long_text(n: usize) -> String {
    doc(&format!("<p>{}</p>", "a&amp;b &#x263A; 😀 ".repeat(n)))
}

fn sibling_blocks(n: usize) -> String {
    doc(&"<p>x</p>".repeat(n))
}

fn runs_deep_down(n: usize) -> String {
    let depth = Limits::BODY.max_depth - 3;
    doc(&format!(
        "{}<p>{}</p>{}",
        "<quote>".repeat(depth),
        "x<br/>".repeat(n),
        "</quote>".repeat(depth)
    ))
}

fn runs_under_many_marks(n: usize) -> String {
    let mut open = String::new();
    let mut close = String::new();
    for mark in 0..MAX_MARK_NESTING {
        let _ = write!(open, "<mark:m{mark} k=\"v\">");
        let _ = write!(close, "</mark:m{}>", MAX_MARK_NESTING - 1 - mark);
    }
    doc(&format!("<p>{open}{}{close}</p>", "x<br/>".repeat(n)))
}

fn many_attributes(n: usize) -> String {
    let mut attrs = String::new();
    for attr in 0..n {
        let _ = write!(attrs, " a{attr}=\"1\"");
    }
    doc(&format!("<p{attrs}>x</p>"))
}

fn malformed_at_the_end(n: usize) -> String {
    format!("<rich-text v=\"1\">{}<p>", "<p>x</p>".repeat(n))
}

fn literal_text(n: usize) -> String {
    "plain text ".repeat(n)
}

fn entities_without_end(n: usize) -> String {
    doc(&format!("<p>{}</p>", "&amp".repeat(n)))
}

const SHAPES: &[(&str, Build)] = &[
    ("long text with references", long_text),
    ("many sibling blocks", sibling_blocks),
    ("many runs deep down", runs_deep_down),
    ("many runs under many marks", runs_under_many_marks),
    ("many attributes", many_attributes),
    ("malformed at the very end", malformed_at_the_end),
    ("literal text", literal_text),
    ("references that never end", entities_without_end),
];

#[test]
fn parsing_work_is_linear_in_the_input() {
    for (name, build) in SHAPES {
        let sizes = [700, 1_400, 700 * 16].map(|n| {
            let input = build(n);
            (input.len(), parse_work(&input, Limits::BODY))
        });
        let [
            (small, small_work),
            (middle, middle_work),
            (large, large_work),
        ] = sizes;
        assert!(large <= Limits::BODY.max_bytes, "{name}: {large} bytes");
        // The work each added byte costs does not grow with the input (a
        // tenth of slack): linear work costs the same from the small to the
        // middle size as from the middle to the large one, quadratic work
        // costs about nine times as much.
        assert!(
            (large_work - middle_work) * (middle - small) * 10
                <= (middle_work - small_work) * (large - middle) * 11,
            "{name}: {sizes:?} (bytes, work)"
        );
        assert!(
            large_work <= WORK_PER_BYTE * large,
            "{name}: {large_work} for {large} bytes"
        );
    }
}

#[test]
fn input_over_the_size_limit_is_not_parsed_at_all() {
    let big = "x".repeat(Limits::BODY.max_bytes + 1);
    assert_eq!(parse_work(&big, Limits::BODY), 0);
}
