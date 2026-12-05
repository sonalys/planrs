//! NFR-RELIABILITY-031: no text, rich text, or stored tree makes the
//! parser, the serializer, the readers, or the diff stop the core. Seeded
//! generators feed random bytes, mutated documents, and random trees
//! (unknown names, wrong types, suffixed keys included), and check that
//! nothing panics and that:
//!
//! - serialize(parse(serialize(t))) is serialize(t), it reads as t does,
//!   and parse(serialize(c)) is c for what conform gives;
//! - conform(t) is canonical, conform is idempotent, and t and conform(t)
//!   read as the same plain text, mentions, and references;
//! - `ProseMirror` JSON and the stored shape read back;
//! - the rich diff applied to a gives what b reads as, and the plain diff
//!   applied to a gives a value whose plain text is the new text.
//!
//! `PLANRS_FUZZ_ITERATIONS` raises the rounds; a failure prints its input,
//! so it reproduces with the same seed.

use std::fmt::Write as _;
use std::panic::{AssertUnwindSafe, catch_unwind};

use planrs_richtext::Edit;
use planrs_richtext::{
    Attrs, Embeds, Limits, MARK_COPY_FACTOR, MARK_OVERHEAD, MAX_FIELD_BYTES, MAX_JSON_NESTING,
    Marks, Node, Parsed, PmError, Scope, StoredError, align_bytes, apply, conform, depth,
    diff_plain, diff_rich, from_pm_json, from_pm_json_str, from_stored_json, from_stored_json_str,
    is_canonical_v1, mentions, normalize, parse, parse_work, plain_text, references, serialize,
    to_pm_json, to_stored_json,
};
use serde_json::{Value, json};

/// A small, seeded xorshift: the same rounds every run.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    fn below(&mut self, n: usize) -> usize {
        usize::try_from(self.next() % (n.max(1) as u64)).unwrap_or(0)
    }

    fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
        &items[self.below(items.len())]
    }

    fn chance(&mut self, percent: usize) -> bool {
        self.below(100) < percent
    }
}

fn rounds(default: usize) -> usize {
    std::env::var("PLANRS_FUZZ_ITERATIONS")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(default)
}

fn attrs(pairs: &[(&str, Value)]) -> Attrs {
    pairs
        .iter()
        .map(|(name, value)| ((*name).to_owned(), value.clone()))
        .collect()
}

const WORDS: &[&str] = &[
    "\u{1}", "\u{FFFF}", "a", "bc", " ", "  ", "\n", "x y", "é", "日本", "😀", "&", "<", ">", "\"",
    "'", "@", "\t", "&amp;", "]]>", "\r\n", "Ann",
];

fn text(rng: &mut Rng) -> String {
    let mut out = String::new();
    for _ in 0..=rng.below(3) {
        out.push_str(rng.pick(WORDS));
    }
    out
}

fn marks(rng: &mut Rng) -> Marks {
    let mut marks = Marks::new();
    for _ in 0..rng.below(4) {
        let (key, value) = match rng.below(11) {
            0 => ("b", json!({})),
            1 => ("i", json!({})),
            2 => ("u", json!({})),
            3 => ("s", json!({})),
            4 => ("code", json!({})),
            5 => (
                "link",
                json!({ "href": text(rng), "title": if rng.chance(50) { Value::Null } else { json!("t") } }),
            ),
            6 => (
                "color",
                json!({ "value": *rng.pick(&["#a1b2c3", "#FFFFFF", "red", "#12"]) }),
            ),
            7 => ("sup", json!({})),
            8 => ("b--q1", json!({})),
            9 => ("x-mark", json!({ "k": "v" })),
            // A value that is not an object of strings, spelled as JSON.
            _ => (
                *rng.pick(&["k", "-n", "x-json"]),
                rng.pick(&[
                    json!(true),
                    json!(2),
                    json!(null),
                    json!("s\u{FFFE}"),
                    json!(["\u{FFFF}", [], {}]),
                    json!({ "a": 1, "\u{FFFE}": "b" }),
                ])
                .clone(),
            ),
        };
        marks.insert(key.to_owned(), value);
    }
    marks
}

fn inline(rng: &mut Rng, depth: usize) -> Vec<Node> {
    let mut nodes = Vec::new();
    for _ in 0..rng.below(5) {
        let node = match rng.below(9) {
            0..=3 => Node::marked(text(rng), marks(rng)),
            4 => Node::element("br", Attrs::new(), vec![]),
            5 => {
                let mut pairs = vec![("label", json!(*rng.pick(&["Ann", "", "B\nC"])))];
                if rng.chance(80) {
                    pairs.push(("user", json!(*rng.pick(&["u1", "u2", ""]))));
                }
                Node::element("mention", attrs(&pairs), vec![])
            }
            6 => {
                let mut pairs = vec![("label", json!(*rng.pick(&["Plan", "", "x y"])))];
                if rng.chance(80) {
                    pairs.push(("doc", json!(*rng.pick(&["d1", "d2"]))));
                }
                if rng.chance(30) {
                    pairs.push(("section", json!("s1")));
                }
                if rng.chance(30) {
                    pairs.push(("property", json!(*rng.pick(&["p1", "p2", ""]))));
                }
                if rng.chance(30) {
                    let paths = [
                        json!("/a"),
                        json!("/a~1b"),
                        json!("a~2"),
                        json!(""),
                        json!(7),
                    ];
                    pairs.push(("path", rng.pick(&paths).clone()));
                }
                Node::element("ref", attrs(&pairs), vec![])
            }
            _ if depth < 4 => Node::element(
                *rng.pick(&["aside", "sup-x", "b--q"]),
                attrs(&[("future", json!("1"))]),
                if rng.chance(70) {
                    vec![Node::marked(text(rng), marks(rng))]
                } else {
                    inline(rng, depth + 1)
                },
            ),
            _ => Node::text(text(rng)),
        };
        nodes.push(node);
    }
    nodes
}

fn paragraph(rng: &mut Rng, depth: usize) -> Node {
    let mut pairs = Vec::new();
    if rng.chance(20) {
        pairs.push(("align", json!(*rng.pick(&["center", "right", "left"]))));
    }
    if rng.chance(10) {
        pairs.push(("future", json!("1")));
    }
    Node::element("p", attrs(&pairs), inline(rng, depth + 1))
}

fn blocks(rng: &mut Rng, depth: usize) -> Vec<Node> {
    (0..rng.below(4)).map(|_| block(rng, depth)).collect()
}

fn item(rng: &mut Rng, depth: usize) -> Node {
    let mut children = vec![paragraph(rng, depth + 1)];
    if depth < 5 && rng.chance(30) {
        children.extend(blocks(rng, depth + 1));
    }
    Node::element("li", Attrs::new(), children)
}

fn block(rng: &mut Rng, depth: usize) -> Node {
    let deeper = depth < 5;
    match rng.below(11) {
        0..=3 => paragraph(rng, depth),
        4 => Node::element(
            "h",
            attrs(&[(
                "level",
                if rng.chance(80) {
                    json!(1 + rng.below(6))
                } else {
                    json!("two")
                },
            )]),
            inline(rng, depth + 1),
        ),
        5 if deeper => {
            let ordered = rng.chance(50);
            Node::element(
                if ordered { "ol" } else { "ul" },
                if ordered {
                    attrs(&[("start", json!(rng.below(3)))])
                } else {
                    Attrs::new()
                },
                (0..=rng.below(3))
                    .map(|_| {
                        if rng.chance(15) {
                            Node::element(
                                "figure",
                                attrs(&[("future", json!("3"))]),
                                vec![Node::text(text(rng))],
                            )
                        } else {
                            item(rng, depth + 1)
                        }
                    })
                    .collect(),
            )
        }
        6 if deeper => Node::element("quote", Attrs::new(), blocks(rng, depth + 1)),
        7 => Node::element("pre", Attrs::new(), vec![Node::text(text(rng))]),
        8 => Node::element("hr", Attrs::new(), vec![]),
        9 if deeper => Node::element(
            *rng.pick(&["aside", "figure", "x-y"]),
            attrs(&[("future", json!("2"))]),
            if rng.chance(50) {
                blocks(rng, depth + 1)
            } else {
                inline(rng, depth + 1)
            },
        ),
        _ => Node::marked(*rng.pick(&["loose", "a b"]), marks(rng)),
    }
}

fn value(rng: &mut Rng) -> Vec<Node> {
    blocks(rng, 0)
}

fn rich(xml: &str) -> Option<Vec<Node>> {
    match parse(xml, Limits::BODY) {
        Ok(Parsed::RichText(nodes)) => Some(nodes),
        _ => None,
    }
}

fn merged(nodes: &[Node]) -> Vec<Node> {
    let mut nodes = nodes.to_vec();
    normalize(&mut nodes);
    nodes
}

fn check<T: std::fmt::Debug>(what: &str, input: &T, test: impl FnOnce()) {
    assert!(
        catch_unwind(AssertUnwindSafe(test)).is_ok(),
        "{what} failed for {input:?}"
    );
}

/// A list item that does not start with a paragraph, which conform gives
/// one (an empty line more in its plain text).
fn has_item_without_paragraph(nodes: &[Node]) -> bool {
    nodes.iter().any(|node| match node {
        Node::Element(element) => {
            (element.name == "li"
                && !matches!(
                    element.children.first().and_then(Node::name),
                    Some("p" | "h" | "pre")
                ))
                || has_item_without_paragraph(&element.children)
        }
        Node::Text(_) => false,
    })
}

/// The names of the elements the format does not list at the top of a
/// value: a diff never removes one (FR-COLLAB-050).
fn unknown_at_top(nodes: &[Node]) -> Vec<String> {
    nodes
        .iter()
        .filter_map(Node::name)
        .filter(|name| {
            !matches!(
                *name,
                "p" | "h" | "ul" | "ol" | "li" | "quote" | "pre" | "hr" | "br" | "mention" | "ref"
            )
        })
        .map(str::to_owned)
        .collect()
}

/// A value `parse` or `from_pm_json` accepted spells back as itself, its
/// canonical form within the size limit.
fn spells_back(nodes: &[Node]) {
    let xml = serialize(nodes);
    assert!(xml.len() <= MAX_FIELD_BYTES, "{} bytes", xml.len());
    assert_eq!(
        rich(&xml),
        Some(nodes.to_vec()),
        "parse(serialize(t)) is t: {xml}"
    );
}

/// Everything that is read from a tree, checked against what it conforms to.
fn reads_consistently(nodes: &[Node]) {
    let conformed = conform(nodes);
    assert!(
        is_canonical_v1(&conformed, Scope::Value),
        "conform is canonical"
    );
    assert_eq!(conform(&conformed), conformed, "conform is idempotent");
    if !has_item_without_paragraph(nodes) {
        assert_eq!(plain_text(&conformed), plain_text(nodes), "plain text");
    }
    assert_eq!(mentions(&conformed), mentions(nodes), "mentions");
    assert_eq!(references(&conformed), references(nodes), "references");
    assert_eq!(
        from_pm_json(&to_pm_json(nodes), Limits::BODY).map_err(|_| ()),
        if depth(&conformed) <= Limits::BODY.max_depth {
            Ok(conformed.clone())
        } else {
            Err(())
        },
        "pm json"
    );
    // The spelling is a fixed point, reads as the tree does, and is exact
    // for what a writer stores.
    let xml = serialize(nodes);
    let Some(parsed) = rich(&xml) else {
        panic!("the spelling of a tree that fits parses: {xml}");
    };
    assert_eq!(serialize(&parsed), xml, "spelling of the spelling");
    assert_eq!(
        conform(&parsed),
        conformed,
        "the spelling reads as the tree"
    );
    assert_eq!(
        rich(&serialize(&conformed)),
        Some(conformed.clone()),
        "canonical round trip"
    );
    assert!(
        depth(&conform(&parsed)) <= Limits::BODY.max_depth,
        "depth as it reads"
    );
    let Ok(stored) = from_stored_json(&to_stored_json(nodes)) else {
        panic!("the stored shape reads back");
    };
    assert_eq!(merged(&stored), merged(nodes), "stored shape");
}

#[test]
fn random_bytes_never_stop_the_parser() {
    let mut rng = Rng(0x5eed_0001);
    for _ in 0..rounds(3_000) {
        let length = rng.below(160);
        let bytes: Vec<u8> = (0..length).map(|_| rng.next().to_le_bytes()[0]).collect();
        let raw = String::from_utf8_lossy(&bytes).into_owned();
        for input in [raw.clone(), format!("<rich-text v=\"1\">{raw}</rich-text>")] {
            check("parse", &input, || {
                if let Some(nodes) = rich(&input) {
                    spells_back(&nodes);
                    reads_consistently(&nodes);
                }
            });
        }
    }
}

const TOKENS: &[&str] = &[
    "<",
    ">",
    "/",
    "</",
    "/>",
    "&",
    ";",
    "&#",
    "&#x",
    "=",
    "\"",
    "'",
    " ",
    "<p>",
    "</p>",
    "<b>",
    "</b>",
    "<_-",
    "<_--k json=\"",
    "\\ufffe",
    "<rich-text v=\"1\">",
    "</rich-text>",
    "<br/>",
    "<mention user=\"u\"/>",
    "<ul><li>",
    "</li></ul>",
    "x",
    "\n",
    "level=\"",
    "<!--",
    "]]>",
    "<?",
    "&amp;",
    "&#0;",
];

#[test]
fn mutated_documents_parse_whole_or_read_as_literal_text() {
    let mut rng = Rng(0x5eed_0002);
    for _ in 0..rounds(2_000) {
        let mut xml = serialize(&value(&mut rng));
        for _ in 0..=rng.below(3) {
            let chars: Vec<char> = xml.chars().collect();
            let at = rng.below(chars.len() + 1);
            let mut edited: String = chars.iter().take(at).collect();
            match rng.below(3) {
                0 => {}
                1 => edited.push_str(rng.pick(TOKENS)),
                _ => edited.push_str(
                    &chars
                        .iter()
                        .skip(rng.below(chars.len() + 1))
                        .take(8)
                        .collect::<String>(),
                ),
            }
            edited.extend(chars.iter().skip(at + rng.below(3)));
            xml = edited;
        }
        check("mutated parse", &xml, || {
            if let Some(nodes) = rich(&xml) {
                spells_back(&nodes);
                reads_consistently(&nodes);
            }
        });
    }
}

#[test]
fn random_trees_round_trip_and_read_consistently() {
    let mut rng = Rng(0x5eed_0003);
    for _ in 0..rounds(2_000) {
        let nodes = value(&mut rng);
        check("round trip", &nodes, || {
            reads_consistently(&nodes);
        });
    }
}

#[test]
fn the_rich_diff_applied_gives_the_new_value() {
    let mut rng = Rng(0x5eed_0004);
    for _ in 0..rounds(2_000) {
        let old = value(&mut rng);
        let new = value(&mut rng);
        check("diff_rich", &(&old, &new), || {
            let edits = diff_rich(&old, &new).expect("the diff fits the tree");
            let mut result = old.clone();
            apply(&mut result, &edits).expect("the edits fit the tree");
            assert_eq!(conform(&result), conform(&new), "{edits:?}");
            assert_eq!(
                unknown_at_top(&result),
                unknown_at_top(&old),
                "kept: {edits:?}"
            );
            // Over a canonical value, the result is the new value exactly.
            let canonical = conform(&old);
            let edits = diff_rich(&canonical, &new).expect("the diff fits the tree");
            let mut result = canonical;
            apply(&mut result, &edits).expect("the edits fit the tree");
            normalize(&mut result);
            assert_eq!(result, conform(&new), "{edits:?}");
            assert_eq!(
                diff_rich(&result, &new),
                Ok(vec![]),
                "a second write writes nothing"
            );
        });
    }
}

#[test]
fn the_rich_diff_of_a_small_change_is_small() {
    let mut rng = Rng(0x5eed_0005);
    for _ in 0..rounds(1_000) {
        let old = conform(&value(&mut rng));
        let mut new = old.clone();
        let edited =
            diff_plain(&new, &format!("{}!", plain_text(&new))).expect("the diff fits the tree");
        apply(&mut new, &edited).expect("the edits fit the tree");
        check("small change", &(&old, &new), || {
            let edits = diff_rich(&old, &new).expect("the diff fits the tree");
            assert!(edits.len() <= 2, "{edits:?}");
        });
    }
}

#[test]
fn the_plain_diff_applied_gives_the_new_text() {
    let mut rng = Rng(0x5eed_0006);
    for _ in 0..rounds(3_000) {
        let old = value(&mut rng);
        let mut chars: Vec<char> = plain_text(&old).chars().collect();
        for _ in 0..=rng.below(3) {
            let at = rng.below(chars.len() + 1);
            let cut = rng.below(4).min(chars.len() - at);
            let insert: Vec<char> = if rng.chance(60) {
                rng.pick(&["", "x", "\n", "@", "Ann", "a\nb", " "])
                    .chars()
                    .collect()
            } else {
                Vec::new()
            };
            chars.splice(at..at + cut, insert);
        }
        let new: String = chars.into_iter().collect();
        check("diff_plain", &(&old, &new), || {
            let edits = diff_plain(&old, &new).expect("the diff fits the tree");
            let mut result = old.clone();
            apply(&mut result, &edits).expect("the edits fit the tree");
            assert_eq!(plain_text(&result), new, "{edits:?}");
            assert_eq!(
                unknown_at_top(&result),
                unknown_at_top(&old),
                "kept: {edits:?}"
            );
            assert_eq!(
                diff_plain(&result, &new),
                Ok(vec![]),
                "a second write writes nothing"
            );
        });
    }
}

/// Inputs at and past every bound the parser has: depth, list item chains,
/// mark nesting, long attribute values, large character references, many
/// blocks. Each parses or reads as literal text within its work bound, and
/// what parses reads within its depth.
fn adversarial(rng: &mut Rng) -> String {
    let max = Limits::BODY.max_depth;
    let around = |rng: &mut Rng, at: usize| at.saturating_sub(3) + rng.below(6);
    let inner = match rng.below(7) {
        0 => {
            let levels = around(rng, max - 2);
            format!(
                "{}<p>x</p>{}",
                "<quote>".repeat(levels),
                "</quote>".repeat(levels)
            )
        }
        1 => {
            let levels = around(rng, max - 2);
            let item = if rng.chance(50) { "<li>" } else { "<ul><li>" };
            let close = if item == "<li>" {
                "</li>"
            } else {
                "</li></ul>"
            };
            format!(
                "<ul>{}<p>x</p>{}</ul>",
                item.repeat(levels / 2),
                close.repeat(levels / 2)
            )
        }
        2 => {
            let levels = around(rng, 64);
            let open: String = (0..levels)
                .map(|m| format!("<_-m{m}>"))
                .collect::<Vec<_>>()
                .concat();
            let close: String = (0..levels)
                .rev()
                .map(|m| format!("</_-m{m}>"))
                .collect::<Vec<_>>()
                .concat();
            format!("<p>{open}{}{close}</p>", "a<br/>".repeat(rng.below(50)))
        }
        3 => format!(
            "<p a=\"{}\"><mention user=\"{}\" label=\"{}\"/></p>",
            "v".repeat(rng.below(60_000)),
            "u".repeat(rng.below(1_000) + 1),
            "&amp;".repeat(rng.below(10_000))
        ),
        4 => format!(
            "<p>{}</p>",
            [
                "&#1114111;",
                "&#1114112;",
                "&#xFFFFFFFF;",
                "&#99999999999;",
                "&#xD800;",
                "&#x10FFFF;",
                "&#9;"
            ]
            .iter()
            .map(|r| r.repeat(rng.below(3)))
            .collect::<Vec<_>>()
            .concat()
        ),
        5 => "<p>x</p>".repeat(rng.below(20_000)),
        _ => {
            let href = "h".repeat(rng.below(4_000));
            format!(
                "<p><link href=\"{href}\">{}</link></p>",
                "a<b>b</b>".repeat(rng.below(3_000))
            )
        }
    };
    format!("<rich-text v=\"1\">{inner}</rich-text>")
}

#[test]
fn adversarial_inputs_stay_within_their_bounds() {
    let mut rng = Rng(0x5eed_0007);
    // Each input is up to 160 KB: the rounds stay at a few thousand however
    // high PLANRS_FUZZ_ITERATIONS is set.
    for _ in 0..rounds(300).min(3_000) {
        let input = adversarial(&mut rng);
        check("adversarial", &input.get(..200), || {
            let work = parse_work(&input, Limits::BODY);
            // Linear in the input, but for the fixed slack of the mark
            // budget, which the parser and conform each read once.
            assert!(
                work <= 96 * input.len() + 2 * MARK_COPY_FACTOR * MAX_FIELD_BYTES + MAX_FIELD_BYTES,
                "{work} for {} bytes",
                input.len()
            );
            if let Some(nodes) = rich(&input) {
                assert!(depth(&conform(&nodes)) <= Limits::BODY.max_depth);
                spells_back(&nodes);
                reads_consistently(&nodes);
            }
        });
    }
}

/// The length of a longest common subsequence, by dynamic programming.
fn lcs(old: &[u8], new: &[u8]) -> usize {
    let mut row = vec![0usize; new.len() + 1];
    for a in old {
        let mut diagonal = 0;
        for (index, b) in new.iter().enumerate() {
            let above = row[index + 1];
            row[index + 1] = if a == b {
                diagonal + 1
            } else {
                above.max(row[index])
            };
            diagonal = above;
        }
    }
    row[new.len()]
}

#[test]
fn the_edit_script_keeps_a_longest_common_subsequence() {
    // NFR-RELIABILITY-039: under the cap, Myers' script keeps as many items
    // as a longest common subsequence; past it, the common start and end.
    let mut rng = Rng(0x5eed_0008);
    for _ in 0..rounds(3_000) {
        let sequence = |rng: &mut Rng| -> Vec<u8> {
            let length = rng.below(40);
            (0..length).map(|_| b"abc"[rng.below(3)]).collect()
        };
        let (old, new) = (sequence(&mut rng), sequence(&mut rng));
        let cap = if rng.chance(30) { rng.below(6) } else { 1_000 };
        let (pairs, capped) = align_bytes(&old, &new, cap);
        assert!(
            pairs
                .windows(2)
                .all(|pair| pair[0].0 < pair[1].0 && pair[0].1 < pair[1].1),
            "{pairs:?}"
        );
        assert!(pairs.iter().all(|&(a, b)| old[a] == new[b]));
        let longest = lcs(&old, &new);
        if capped {
            assert!(
                old.len() + new.len() - 2 * longest > cap,
                "{old:?} {new:?} {cap}"
            );
        } else {
            assert_eq!(pairs.len(), longest, "{old:?} {new:?}");
        }
    }
}

const JSON_KEYS: &[&str] = &[
    "type",
    "content",
    "text",
    "marks",
    "attrs",
    "element",
    "children",
    "insert",
    "attributes",
    "doc",
    "p",
    "href",
    "level",
    "user",
    "",
];

fn json_value(rng: &mut Rng, depth: usize) -> Value {
    match rng.below(if depth > 6 { 4 } else { 8 }) {
        0 => Value::Null,
        1 => json!(rng.chance(50)),
        2 => json!(*rng.pick(&[0.0, 2.0, -1.5, 1e300, 9_007_199_254_740_993.0])),
        3 => json!(*rng.pick(&[
            "doc", "text", "p", "h", "b", "link", "", "x", "\u{1}", "😀", "\u{FFFE}", "\u{FFFF}"
        ])),
        4 | 5 => Value::Array(
            (0..rng.below(4))
                .map(|_| json_value(rng, depth + 1))
                .collect(),
        ),
        _ => {
            let mut object = serde_json::Map::new();
            for _ in 0..rng.below(5) {
                object.insert(
                    (*rng.pick(JSON_KEYS)).to_owned(),
                    json_value(rng, depth + 1),
                );
            }
            if rng.chance(50) {
                object.insert(
                    "type".into(),
                    json!(*rng.pick(&["doc", "text", "p", "h", "mention", "aside"])),
                );
            }
            Value::Object(object)
        }
    }
}

#[test]
fn arbitrary_json_never_stops_the_json_readers() {
    let mut rng = Rng(0x5eed_0009);
    for _ in 0..rounds(5_000) {
        let mut value = json_value(&mut rng, 0);
        if rng.chance(50) {
            value = json!({ "type": "doc", "content": [value] });
        }
        check("json readers", &value, || {
            let from_pm = from_pm_json(&value, Limits::BODY);
            if let Ok(nodes) = &from_pm {
                spells_back(nodes);
                reads_consistently(nodes);
            }
            let stored = from_stored_json(&value);
            match &stored {
                Ok(nodes) if depth(nodes) < Limits::BODY.max_depth => reads_consistently(nodes),
                Ok(_) | Err(StoredError::Malformed | StoredError::TooDeep) => {}
                Err(StoredError::Embed) => panic!("only a strict read refuses an embed"),
            }
            // Read from its text, as the browser hands it, the same.
            let text = value.to_string();
            assert_eq!(from_pm_json_str(&text, Limits::BODY), from_pm);
            assert_eq!(from_stored_json_str(&text, Embeds::Skip), stored);
        });
    }
}

fn random_path(rng: &mut Rng) -> Vec<usize> {
    (0..rng.below(4)).map(|_| rng.below(4)).collect()
}

fn random_edit(rng: &mut Rng) -> Edit {
    let path = random_path(rng);
    let at = rng.below(8);
    match rng.below(7) {
        0 => Edit::InsertNodes {
            parent: random_path(rng),
            index: rng.below(5),
            nodes: blocks(rng, 3),
        },
        1 => Edit::RemoveNodes {
            parent: random_path(rng),
            index: rng.below(5),
            count: rng.below(4),
        },
        2 => Edit::InsertText {
            insert: text(rng),
            text: path,
            at,
            marks: marks(rng),
        },
        3 => Edit::DeleteText {
            text: path,
            at,
            len: rng.below(6),
        },
        4 => Edit::Format {
            text: path,
            at,
            len: rng.below(6),
            marks: [(
                "b".to_owned(),
                if rng.chance(50) {
                    Some(json!({}))
                } else {
                    None
                },
            )]
            .into(),
        },
        5 => Edit::SetAttr {
            node: random_path(rng),
            name: "level".into(),
            value: json!(rng.below(9)),
        },
        _ => Edit::RemoveAttr {
            node: random_path(rng),
            name: "align".into(),
        },
    }
}

#[test]
fn arbitrary_edits_never_stop_apply() {
    // Paths, indexes, and offsets in range and out of it, and offsets
    // inside a character: an edit fits, or is refused.
    let mut rng = Rng(0x5eed_000a);
    for _ in 0..rounds(5_000) {
        let original = value(&mut rng);
        let edits: Vec<Edit> = (0..=rng.below(4)).map(|_| random_edit(&mut rng)).collect();
        check("apply", &(&original, &edits), || {
            let mut nodes = original.clone();
            for edit in &edits {
                let before = nodes.clone();
                if apply(&mut nodes, std::slice::from_ref(edit)).is_err() {
                    assert_eq!(nodes, before, "a refused edit changes nothing");
                }
            }
            let _ = plain_text(&nodes);
            let _ = serialize(&nodes);
        });
    }
}

#[test]
fn a_capped_diff_keeps_blocks_the_format_does_not_list() {
    // Values past the edit cap, with unknown blocks among them.
    let mut rng = Rng(0x5eed_000b);
    for _ in 0..rounds(20).min(200) {
        let build = |rng: &mut Rng| -> Vec<Node> {
            (0..1_100)
                .map(|n| {
                    if rng.chance(2) {
                        Node::element("aside", attrs(&[]), vec![Node::text(format!("u{n}"))])
                    } else {
                        Node::element(
                            "p",
                            attrs(&[]),
                            vec![Node::text(format!("{}{n}", rng.below(1_000)))],
                        )
                    }
                })
                .collect()
        };
        let (old, new) = (build(&mut rng), conform(&build(&mut rng)));
        check("capped diff", &old.len(), || {
            let edits = diff_rich(&old, &new).expect("the diff fits the tree");
            let mut result = old.clone();
            apply(&mut result, &edits).expect("the edits fit the tree");
            assert_eq!(conform(&result), new);
            assert_eq!(unknown_at_top(&result), unknown_at_top(&old));
            let edits = diff_plain(&old, &plain_text(&new)).expect("the diff fits the tree");
            let mut result = old.clone();
            apply(&mut result, &edits).expect("the edits fit the tree");
            assert_eq!(plain_text(&result), plain_text(&new));
            assert_eq!(unknown_at_top(&result), unknown_at_top(&old));
        });
    }
}

#[test]
fn values_near_the_mark_budget_spell_back_or_are_refused() {
    // A long link over many lines, its marks near the budget of 16 times
    // the size limit: from XML and from ProseMirror JSON, what is read
    // spells back as itself, and what is past the budget is refused, never
    // read as literal text.
    let mut rng = Rng(0x5eed_000c);
    let budget = MARK_COPY_FACTOR * MAX_FIELD_BYTES;
    let (mut kept, mut refused) = (0, 0);
    for _ in 0..rounds(16).min(64) {
        let href = 1_000 + rng.below(3_000);
        // What one line's link takes: the mark, its key, its object, and
        // its two entries.
        let per_line = MARK_OVERHEAD
            + "link".len()
            + 3 * size_of::<Value>()
            + 2 * size_of::<String>()
            + "href".len()
            + "title".len()
            + href;
        let lines = budget / per_line * (90 + rng.below(20)) / 100;
        let href_text = "h".repeat(href);
        let xml = format!(
            "<rich-text v=\"1\"><p><link href=\"{href_text}\">{}</link></p></rich-text>",
            "a<br/>".repeat(lines)
        );
        let from_xml = parse(&xml, Limits::BODY);
        match &from_xml {
            Ok(Parsed::RichText(nodes)) => {
                spells_back(nodes);
                kept += 1;
            }
            other => {
                assert_eq!(other, &Err(planrs_richtext::TooLarge), "{href} x {lines}");
                refused += 1;
            }
        }
        let mut content = Vec::new();
        for _ in 0..lines {
            content.push(json!({ "type": "text", "text": "a",
                "marks": [{ "type": "link", "attrs": { "href": href_text, "title": null } }] }));
            content.push(json!({ "type": "br" }));
        }
        let pm = json!({ "type": "doc", "content": [{ "type": "p", "content": content }] });
        match from_pm_json(&pm, Limits::BODY) {
            Ok(nodes) => {
                spells_back(&nodes);
                assert_eq!(
                    Ok(Parsed::RichText(nodes)),
                    from_xml,
                    "the same value either way"
                );
            }
            Err(error) => assert_eq!(error, PmError::TooLarge, "{href} x {lines}"),
        }
    }
    assert!(kept > 0 && refused > 0, "{kept} kept, {refused} refused");
}

/// A value's JSON as a `json` attribute's text: U+FFFE and U+FFFF as JSON
/// escapes, which XML forbids raw, and the markup characters as XML
/// references.
/// A JSON value as JavaScript holds it: every number the nearest `f64`, a
/// whole one of magnitude at most 2^53 − 1 as an integer.
fn as_javascript(value: &Value) -> Value {
    match value {
        Value::Number(number) => {
            let float = number.as_f64().unwrap_or(0.0);
            if float.fract() == 0.0 && float.abs() <= 9_007_199_254_740_991.0 {
                // Whole and in range: the conversion is exact.
                #[allow(clippy::cast_possible_truncation)]
                let whole = float as i64;
                json!(whole)
            } else {
                json!(float)
            }
        }
        Value::Array(items) => Value::Array(items.iter().map(as_javascript).collect()),
        Value::Object(object) => Value::Object(
            object
                .iter()
                .map(|(key, value)| (key.clone(), as_javascript(value)))
                .collect(),
        ),
        other => other.clone(),
    }
}

fn json_attr(value: &Value) -> String {
    serde_json::to_string(value)
        .unwrap_or_default()
        .replace('\u{FFFE}', "\\uFFFE")
        .replace('\u{FFFF}', "\\uffff")
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('"', "&quot;")
}

#[test]
fn mark_values_spelled_as_json_read_back_as_written() {
    // Unknown marks with any JSON value, written in XML: a value that is not
    // an object of strings reads as the value its JSON spells and spells
    // back; an object of strings under `_--` is malformed.
    let mut rng = Rng(0x5eed_000d);
    for _ in 0..rounds(2_000) {
        let value = json_value(&mut rng, 0);
        let key = *rng.pick(&["k", "x-y", "-z", "", "b--q1"]);
        let mut tag = String::from("_--");
        for (index, byte) in key.bytes().enumerate() {
            let plain = byte.is_ascii_alphanumeric() || byte == b'-';
            if plain && (index > 0 || byte.is_ascii_alphabetic()) {
                tag.push(char::from(byte));
            } else {
                let _ = write!(tag, "_{byte:02X}");
            }
        }
        let xml = format!(
            r#"<rich-text v="1"><p>a<{tag} json="{}">b</{tag}></p></rich-text>"#,
            json_attr(&value)
        );
        check("json mark", &xml, || {
            let strings = value
                .as_object()
                .is_some_and(|object| object.values().all(Value::is_string));
            match rich(&xml) {
                Some(nodes) => {
                    assert!(!strings, "an object of strings is spelled as attributes");
                    let Some(Node::Element(p)) = nodes.first() else {
                        panic!("a paragraph");
                    };
                    let Some(Node::Text(text)) = p.children.first() else {
                        panic!("a text");
                    };
                    assert_eq!(
                        text.runs.last().and_then(|run| run.marks.get(key)),
                        Some(&as_javascript(&value))
                    );
                    spells_back(&nodes);
                    reads_consistently(&nodes);
                }
                None => assert!(strings, "a value spelled as JSON reads"),
            }
        });
    }
}

/// How deeply JSON text nests arrays and objects, its strings holding no
/// bracket.
fn nesting(text: &str) -> usize {
    let mut depth = 0_usize;
    let mut most = 0;
    for byte in text.bytes() {
        match byte {
            b'[' | b'{' => {
                depth += 1;
                most = most.max(depth);
            }
            b']' | b'}' => depth -= 1,
            _ => {}
        }
    }
    most
}

#[test]
fn json_text_as_deep_as_a_tree_may_nest_reads() {
    // DR-0068 (b): the deepest value a root holds, its text at
    // `MAX_TYPE_DEPTH` carrying a mark whose value nests as deep as a `json`
    // attribute may (127), reads from its stored and its ProseMirror JSON
    // text, which nest exactly `MAX_JSON_NESTING` levels; one level more is
    // too deep.
    let quotes = Limits::ROOT.max_depth - 2;
    let value = format!("{}[]{}", "[".repeat(126), "]".repeat(126));
    let xml = format!(
        "<rich-text v=\"1\">{}<p><_--x-mark json=\"{value}\">deep</_--x-mark></p>{}</rich-text>",
        "<quote>".repeat(quotes),
        "</quote>".repeat(quotes),
    );
    let Ok(Parsed::RichText(tree)) = parse(&xml, Limits::ROOT) else {
        panic!("the deepest value is rich text");
    };
    assert_eq!(depth(&tree), Limits::ROOT.max_depth);

    let stored = to_stored_json(&tree).to_string();
    assert_eq!(nesting(&stored), MAX_JSON_NESTING);
    assert_eq!(
        from_stored_json_str(&stored, Embeds::Refuse).as_ref(),
        Ok(&tree)
    );
    let deeper = stored.replacen("[]", "[[]]", 1);
    assert_eq!(nesting(&deeper), MAX_JSON_NESTING + 1);
    assert_eq!(
        from_stored_json_str(&deeper, Embeds::Skip),
        Err(StoredError::TooDeep)
    );

    let mut attrs = json!({});
    for _ in 1..127 {
        attrs = json!({ "k": attrs });
    }
    let mut node = json!({ "type": "p", "content": [{
        "type": "text",
        "text": "deep",
        "marks": [{ "type": "x-mark", "attrs": attrs }],
    }] });
    for _ in 0..quotes {
        node = json!({ "type": "quote", "content": [node] });
    }
    let doc = json!({ "type": "doc", "content": [node] });
    let text = doc.to_string();
    assert_eq!(nesting(&text), MAX_JSON_NESTING);
    let read = from_pm_json_str(&text, Limits::ROOT);
    assert!(
        read.as_ref()
            .is_ok_and(|nodes| depth(nodes) == Limits::ROOT.max_depth)
    );
    assert_eq!(read, from_pm_json(&doc, Limits::ROOT));
    let deeper = text.replacen("{}", "{\"k\":{}}", 1);
    assert_eq!(nesting(&deeper), MAX_JSON_NESTING + 1);
    assert_eq!(
        from_pm_json_str(&deeper, Limits::ROOT),
        Err(PmError::TooDeep)
    );
}

#[test]
fn json_text_nested_past_any_tree_is_refused_without_recursion() {
    // NFR-RELIABILITY-031: 100,000 nested arrays, closed or not, or nested
    // objects, are refused before they are parsed, on a stack far too small for a
    // reader that recursed once per level.
    let levels = 100_000;
    let inputs = [
        format!("{}{}", "[".repeat(levels), "]".repeat(levels)),
        "[".repeat(levels),
        // Within the size limit: 25,000 objects.
        format!("{}{}", "{\"a\":".repeat(levels / 4), "}".repeat(levels / 4)),
        format!(
            "{{\"type\":\"doc\",\"content\":{}{}}}",
            "[".repeat(levels),
            "]".repeat(levels)
        ),
    ];
    let refused = std::thread::Builder::new()
        .stack_size(64 * 1024)
        .spawn(move || {
            inputs
                .iter()
                .map(|input| {
                    (
                        from_stored_json_str(input, Embeds::Skip),
                        from_pm_json_str(input, Limits::ROOT),
                    )
                })
                .collect::<Vec<_>>()
        })
        .expect("a thread")
        .join()
        .expect("no overflow");
    for outcome in refused {
        assert_eq!(outcome, (Err(StoredError::TooDeep), Err(PmError::TooDeep)));
    }
    // Brackets inside strings are no nesting.
    let brackets = format!("\"{}\\\"{}\"", "[".repeat(levels), "{".repeat(levels));
    let text = format!("[{{\"text\":[{{\"insert\":{brackets}}}]}}]");
    assert!(from_stored_json_str(&text, Embeds::Skip).is_ok());
}

#[test]
fn a_stored_value_nested_past_any_tree_is_read_on_a_small_stack() {
    // NFR-RELIABILITY-031: a hostile `Value`, handed as it is (no text, so
    // no text bound applies), is read with recursion bounded by the
    // tree's depth limit, never by its nesting: 100,000 nested elements are
    // too deep, 100,000 nested lists are no tree, and a mark's and an
    // attribute's value nested 100,000 levels are left out, on a stack far
    // too small for a frame per level. Dropping such a `Value` recurses
    // once per level, so each is held in `ManuallyDrop`, never dropped; and
    // each is built by moving values in, as `json!` would copy one
    // recursively.
    let levels = 100_000;
    let object = |entries: Vec<(&str, Value)>| {
        Value::Object(
            entries
                .into_iter()
                .map(|(key, value)| (key.to_owned(), value))
                .collect(),
        )
    };
    let arrays = || {
        let mut value = json!([]);
        for _ in 1..levels {
            value = Value::Array(vec![value]);
        }
        value
    };
    let mut elements = json!([]);
    for _ in 0..levels {
        elements = Value::Array(vec![object(vec![
            ("element", json!("quote")),
            ("children", elements),
        ])]);
    }
    let run = object(vec![
        ("insert", json!("a")),
        (
            "attributes",
            object(vec![("x-n", arrays()), ("b", json!({}))]),
        ),
    ]);
    let values = Value::Array(vec![object(vec![
        ("element", json!("p")),
        ("attrs", object(vec![("x-attr", arrays())])),
        (
            "children",
            Value::Array(vec![object(vec![("text", Value::Array(vec![run]))])]),
        ),
    ])]);
    // Never dropped, even when a read panics and the thread unwinds.
    let inputs = std::mem::ManuallyDrop::new(vec![elements, arrays(), values]);
    let outcomes = std::thread::Builder::new()
        .stack_size(256 * 1024)
        .spawn(move || inputs.iter().map(from_stored_json).collect::<Vec<_>>())
        .expect("a thread")
        .join()
        .expect("no overflow");
    let paragraph = Node::element(
        "p",
        Attrs::new(),
        vec![Node::marked("a", [("b".to_owned(), json!({}))].into())],
    );
    assert_eq!(
        outcomes,
        vec![
            Err(StoredError::TooDeep),
            Err(StoredError::Malformed),
            Ok(vec![paragraph]),
        ]
    );
}

#[test]
fn a_strict_read_refuses_an_embed() {
    // DR-0068 (b): a Yjs embed (an insert that is not a string) is left out
    // by a tolerant read, so its text reads short of Yrs's offsets; a strict
    // read refuses the tree instead.
    let text = r#"[{"element":"p","children":[{"text":[{"insert":"a"},{"insert":{"image":"x"}},{"insert":"b"}]}]}]"#;
    let skipped = from_stored_json_str(text, Embeds::Skip);
    assert_eq!(
        skipped,
        from_stored_json(&serde_json::from_str(text).expect("JSON"))
    );
    assert_eq!(skipped.map(|nodes| plain_text(&nodes)), Ok("ab".to_owned()));
    assert_eq!(
        from_stored_json_str(text, Embeds::Refuse),
        Err(StoredError::Embed)
    );
    assert_eq!(
        from_stored_json_str(&text.replace(r#"{"image":"x"}"#, "5"), Embeds::Refuse),
        Err(StoredError::Embed)
    );
}

#[test]
fn the_value_bound_counts_objects_and_mixes_as_arrays() {
    // DR-0068 (b): 127 levels of arrays, of objects, or of both in turn are
    // read; 128 are left out by a tolerant read and refuse a strict one.
    let arrays = |depth: usize| format!("{}{}", "[".repeat(depth), "]".repeat(depth));
    let objects = |depth: usize| {
        format!(
            "{}{{}}{}",
            r#"{"a":"#.repeat(depth - 1),
            "}".repeat(depth - 1)
        )
    };
    let mixed = |depth: usize| {
        let (mut open, mut close) = (String::new(), String::new());
        for level in 0..depth - 1 {
            if level % 2 == 0 {
                open.push('[');
                close.insert(0, ']');
            } else {
                open.push_str(r#"{"a":"#);
                close.insert(0, '}');
            }
        }
        let inner = if depth % 2 == 1 { "[]" } else { "{}" };
        format!("{open}{inner}{close}")
    };
    let shapes: [(&str, &dyn Fn(usize) -> String); 3] = [
        ("arrays", &arrays),
        ("objects", &objects),
        ("mixed", &mixed),
    ];
    for (shape, value) in shapes {
        let tree = |depth: usize| {
            format!(
                r#"[{{"element":"p","attrs":{{"x-attr":{v}}},"children":[{{"text":[{{"insert":"a","attributes":{{"x-n":{v}}}}}]}}]}}]"#,
                v = value(depth)
            )
        };
        let read = |depth: usize| from_stored_json_str(&tree(depth), Embeds::Skip).expect("read");
        let holds = |nodes: &[Node]| match nodes.first() {
            Some(Node::Element(p)) => (
                p.attrs.contains_key("x-attr"),
                matches!(p.children.first(), Some(Node::Text(text)) if text.runs[0].marks.contains_key("x-n")),
            ),
            _ => panic!("a paragraph"),
        };
        assert_eq!(holds(&read(127)), (true, true), "{shape} at 127");
        assert_eq!(holds(&read(128)), (false, false), "{shape} at 128");
        assert!(
            from_stored_json_str(&tree(127), Embeds::Refuse).is_ok(),
            "{shape}"
        );
        assert_eq!(
            from_stored_json_str(&tree(128), Embeds::Refuse),
            Err(StoredError::TooDeep),
            "{shape}"
        );
    }
}

#[test]
fn a_strict_read_refuses_a_value_nested_too_deep() {
    // DR-0068 (b): a mark's or an attribute's value nested past 127 levels
    // is left out by a tolerant read and refuses a strict one, so the
    // validator never calls a tree canonical by not seeing it.
    let nested = |depth: usize| format!("{}{}", "[".repeat(depth), "]".repeat(depth));
    let mark = |depth: usize| {
        format!(
            r#"[{{"element":"p","children":[{{"text":[{{"insert":"a","attributes":{{"x-n":{}}}}}]}}]}}]"#,
            nested(depth)
        )
    };
    let align = |depth: usize| {
        format!(
            r#"[{{"element":"p","attrs":{{"align":{}}},"children":[{{"text":[{{"insert":"a"}}]}}]}}]"#,
            nested(depth)
        )
    };
    for text in [mark(128), align(128)] {
        let tolerant = from_stored_json_str(&text, Embeds::Skip).expect("a tolerant read");
        assert!(is_canonical_v1(&tolerant, Scope::Value), "left out: {text}");
        assert_eq!(
            from_stored_json_str(&text, Embeds::Refuse),
            Err(StoredError::TooDeep)
        );
    }
    for text in [mark(127), align(127)] {
        let strict = from_stored_json_str(&text, Embeds::Refuse).expect("a strict read");
        assert!(!is_canonical_v1(&strict, Scope::Value), "kept: {text}");
    }
}
