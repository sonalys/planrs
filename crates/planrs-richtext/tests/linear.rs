//! NFR-RELIABILITY-032: parsing rich text takes time linear in its size.
//!
//! Measured without a clock, so it cannot flake: the parser counts its work
//! (every token, every byte it passes over, every frame of its stack it
//! looks at, every mark it copies onto a run, every attribute it types), and
//! each shape is parsed at three sizes. Linear work costs the same per
//! added byte between the small and middle sizes as between the middle and
//! the large one; quadratic work would cost about nine times as much. The
//! work per byte is also bounded outright, but for the marks copied onto
//! runs: each copy is charged what the mark takes in memory, and the mark
//! budget, a fixed multiple of the size limit, bounds them all told.

use std::fmt::Write as _;

use planrs_richtext::{
    Limits, MARK_COPY_FACTOR, MAX_FIELD_BYTES, Node, Parsed, TooLarge, diff_plain, diff_rich,
    diff_work, parse, parse_work, plain_text, serialize,
};

/// The most work the parser may do per byte of any input.
const WORK_PER_BYTE: usize = 64;

fn doc(inner: &str) -> String {
    format!("<rich-text v=\"1\">{inner}</rich-text>")
}

/// An input built from `n` repetitions of a shape's unit.
type Build = fn(usize) -> String;

/// Whether a shape copies marks onto runs, which the mark budget bounds.
const COPIES: bool = true;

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
    for mark in 0..64 {
        let _ = write!(open, "<_-m{mark} k=\"v\">");
        let _ = write!(close, "</_-m{}>", 64 - 1 - mark);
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

fn one_link_over_many_runs(n: usize) -> String {
    doc(&format!(
        "<p><link href=\"https://example.com/{}\">{}</link></p>",
        "x".repeat(20),
        "a<br/>".repeat(n)
    ))
}

fn entities_without_end(n: usize) -> String {
    doc(&format!("<p>{}</p>", "&amp".repeat(n)))
}

const SHAPES: &[(&str, Build, bool)] = &[
    ("long text with references", long_text, !COPIES),
    ("many sibling blocks", sibling_blocks, !COPIES),
    ("many runs deep down", runs_deep_down, !COPIES),
    ("many runs under many marks", runs_under_many_marks, COPIES),
    ("many attributes", many_attributes, !COPIES),
    ("malformed at the very end", malformed_at_the_end, !COPIES),
    ("literal text", literal_text, !COPIES),
    ("references that never end", entities_without_end, !COPIES),
    ("one link over many runs", one_link_over_many_runs, COPIES),
];

#[test]
fn parsing_work_is_linear_in_the_input() {
    for (name, build, copies) in SHAPES {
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
        let budget = if *copies {
            MARK_COPY_FACTOR * Limits::BODY.max_bytes
        } else {
            0
        };
        assert!(
            large_work <= WORK_PER_BYTE * large + budget,
            "{name}: {large_work} for {large} bytes"
        );
    }
}

#[test]
fn input_over_the_size_limit_is_not_parsed_at_all() {
    let big = "x".repeat(Limits::BODY.max_bytes + 1);
    assert_eq!(parse_work(&big, Limits::BODY), 0);
}

fn tree(xml: &str) -> Vec<Node> {
    match parse(xml, Limits::BODY) {
        Ok(Parsed::RichText(nodes)) => nodes,
        other => panic!("not rich text: {other:?}"),
    }
}

#[test]
fn a_mark_copied_onto_runs_past_the_budget_is_refused() {
    // NFR-RELIABILITY-032: a 128 KB link over 20,000 runs would copy 2.5 GB;
    // the parser stops copying at the budget, and refuses the value.
    let href = "x".repeat(128 * 1024);
    let xml = doc(&format!(
        "<p><link href=\"{href}\">{}</link></p>",
        "a<br/>".repeat(20_000)
    ));
    assert!(xml.len() <= Limits::BODY.max_bytes);
    assert_eq!(parse(&xml, Limits::BODY), Err(TooLarge));
    assert!(parse_work(&xml, Limits::BODY) <= WORK_PER_BYTE * xml.len());
    // Within the budget, the mark is read onto every run.
    let fits = doc(&format!(
        "<p><link href=\"{}\">{}</link></p>",
        "x".repeat(100),
        "a<br/>".repeat(1_000)
    ));
    assert!(matches!(
        parse(&fits, Limits::BODY),
        Ok(Parsed::RichText(_))
    ));
}

#[test]
fn the_canonical_form_fits_the_size_limit_and_reads_back() {
    // What parses has a canonical form within the size limit (a value whose
    // canonical form would be larger is refused), and it reads back as the
    // value.
    let inputs = [
        one_link_over_many_runs(5_000),
        doc(&format!(
            "<p><_-x k=\"{}\">{}</_-x></p>",
            "v".repeat(30),
            "a<b>b</b>".repeat(3_000)
        )),
        doc(&format!(
            "<p t='{}'>{}</p>",
            "\"".repeat(10_000),
            "\"".repeat(10_000)
        )),
        doc(&"<p>x</p>".repeat(10_000)),
    ];
    for input in inputs {
        match parse(&input, Limits::BODY) {
            Ok(Parsed::RichText(nodes)) => {
                let output = serialize(&nodes);
                assert!(output.len() <= MAX_FIELD_BYTES, "{} bytes", output.len());
                assert_eq!(tree(&output), nodes);
            }
            other => assert_eq!(other, Err(TooLarge), "{} bytes", input.len()),
        }
    }
    // A mark over many lines (runs that `br`s part) is spelled once, not
    // once per run.
    let input = one_link_over_many_runs(5_000);
    assert!(serialize(&tree(&input)).len() <= input.len());
}

/// `n` mentions under one link of a 1,000-byte `href`, each between two
/// linked letters.
fn atoms_under_one_link(n: usize) -> String {
    doc(&format!(
        "<p><link href=\"{}\">a{}</link></p>",
        "h".repeat(1_000),
        "<mention label=\"\" user=\"u\"/>a".repeat(n)
    ))
}

#[test]
fn atoms_under_a_long_mark_cost_a_mark_each_and_meet_the_size_limit() {
    // DR-0068 (b): an atom is spelled outside the marks, so the canonical
    // form spells a mark again after each atom it spans: a 1,000-byte link
    // over n mentions costs about 1 KB per mention, where the input spells
    // it once. The size limit on the canonical form bounds it: the largest
    // n whose canonical form fits is accepted, and n + 1 is refused.
    let spelled = |n: usize| serialize(&tree(&atoms_under_one_link(n))).len();
    let (first, step) = (spelled(0), spelled(1) - spelled(0));
    assert_eq!(spelled(2) - spelled(1), step, "each atom costs the same");
    assert!(step > 1_000, "a mention costs its link again: {step} bytes");
    let most = (MAX_FIELD_BYTES - first) / step;
    let accepted = atoms_under_one_link(most);
    assert!(
        accepted.len() < MAX_FIELD_BYTES / 4,
        "the input stays small"
    );
    assert_eq!(spelled(most), first + most * step);
    assert!(spelled(most) <= MAX_FIELD_BYTES);
    assert_eq!(
        parse(&atoms_under_one_link(most + 1), Limits::BODY),
        Err(TooLarge)
    );
}

/// A value before and after, built from `n` repetitions of a unit.
type DiffShape = fn(usize) -> (String, String);

/// The diff's work at three sizes, and the bytes read at the largest.
fn diff_costs(build: impl Fn(usize) -> (String, String)) -> [(usize, usize); 3] {
    [500, 1_000, 8_000].map(|n| {
        let (old, new) = build(n);
        let (old_tree, new_tree) = (tree(&old), tree(&new));
        let ((), work) = diff_work(|| {
            let _ = diff_rich(&old_tree, &new_tree);
            let _ = diff_plain(&old_tree, &plain_text(&new_tree));
        });
        (old.len() + new.len(), work)
    })
}

#[test]
fn diffing_work_is_linear_in_what_it_reads() {
    // NFR-RELIABILITY-039: a diff's cost is bounded by its size; marks are
    // worked out once per run, not once per character.
    let shapes: [(&str, DiffShape); 5] = [
        ("a long link over a long run", |n| {
            let link = format!("<link href=\"{}\">", "h".repeat(n));
            (
                doc(&format!("<p>{link}{}x</link></p>", "t".repeat(n))),
                doc(&format!("<p>{link}{}y</link></p>", "t".repeat(n))),
            )
        }),
        ("a link removed from many runs", |n| {
            (
                one_link_over_many_runs(n),
                doc(&format!("<p>{}</p>", "a<br/>".repeat(n))),
            )
        }),
        ("one character of a long marked paragraph", |n| {
            let link = "<link href=\"https://example.com/page\">";
            (
                doc(&format!(
                    "<p>{link}{}x{}</link></p>",
                    "ab ".repeat(n),
                    "cd ".repeat(n)
                )),
                doc(&format!(
                    "<p>{link}{}y{}</link></p>",
                    "ab ".repeat(n),
                    "cd ".repeat(n)
                )),
            )
        }),
        ("one block of many", |n| {
            (
                doc(&format!(
                    "{}<p>x</p>{}",
                    "<p>a</p>".repeat(n),
                    "<p>b</p>".repeat(n)
                )),
                doc(&format!(
                    "{}<p>y</p>{}",
                    "<p>a</p>".repeat(n),
                    "<p>b</p>".repeat(n)
                )),
            )
        }),
        ("bold over alternate words", |n| {
            (
                doc(&format!("<p>{}</p>", "word ".repeat(n))),
                doc(&format!("<p>{}</p>", "<b>word</b> ".repeat(n))),
            )
        }),
    ];
    for (name, build) in shapes {
        let costs = diff_costs(build);
        let [
            (small, small_work),
            (middle, middle_work),
            (large, large_work),
        ] = costs;
        assert!(
            (large_work - middle_work) * (middle - small) * 10
                <= (middle_work - small_work) * (large - middle) * 11,
            "{name}: {costs:?} (bytes, work)"
        );
        assert!(
            large_work <= 8 * WORK_PER_BYTE * large,
            "{name}: {large_work} for {large} bytes"
        );
    }
}

#[test]
fn formatting_many_words_at_the_size_limit_is_linear() {
    // NFR-RELIABILITY-032: the edits of a diff are addressed and performed
    // in work linear in what they touch, up to a value at the size limit.
    let build = |n: usize| -> (String, String) {
        (
            doc(&format!("<p>{}</p>", "word ".repeat(n))),
            doc(&format!("<p>{}</p>", "<b>word</b> ".repeat(n))),
        )
    };
    let costs = [1_000, 2_000, 20_000].map(|n| {
        let (old, new) = build(n);
        assert!(new.len() <= MAX_FIELD_BYTES);
        let (old_tree, new_tree) = (tree(&old), tree(&new));
        let (edits, work) = diff_work(|| diff_rich(&old_tree, &new_tree));
        assert!(edits.is_ok_and(|edits| edits.len() == n));
        (old.len() + new.len(), work)
    });
    let [
        (small, small_work),
        (middle, middle_work),
        (large, large_work),
    ] = costs;
    assert!(
        (large_work - middle_work) * (middle - small) * 10
            <= (middle_work - small_work) * (large - middle) * 11,
        "{costs:?} (bytes, work)"
    );
    assert!(large_work <= 8 * WORK_PER_BYTE * large, "{costs:?}");
}

#[test]
fn a_large_mark_of_one_stored_run_is_read_once() {
    // One stored run under a 100 KB link, written as many runs without it:
    // the link is read once, not once per run it meets.
    let href = "h".repeat(100 * 1024);
    let words = 5_000;
    let old = doc(&format!(
        "<p><link href=\"{href}\">{}</link></p>",
        "word ".repeat(words)
    ));
    let new = doc(&format!("<p>{}</p>", "<b>word</b> word ".repeat(words / 2)));
    let (old_tree, new_tree) = (tree(&old), tree(&new));
    let (edits, work) = diff_work(|| diff_rich(&old_tree, &new_tree));
    assert!(edits.is_ok());
    assert!(
        work <= 16 * (old.len() + new.len()),
        "{work} for {} bytes",
        old.len() + new.len()
    );
}
