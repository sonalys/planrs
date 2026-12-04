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

use std::panic::{AssertUnwindSafe, catch_unwind};

use planrs_richtext::{
    Attrs, Limits, Marks, Node, Parsed, Scope, apply, conform, depth, diff_plain, diff_rich,
    from_pm_json, from_stored_json, is_canonical_v1, mentions, normalize, parse, plain_text,
    references, serialize, to_pm_json, to_stored_json,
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
        let (key, value) = match rng.below(10) {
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
            _ => ("x-mark", json!({ "k": "v" })),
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
                (0..=rng.below(3)).map(|_| item(rng, depth + 1)).collect(),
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
            let edits = diff_rich(&old, &new);
            let mut result = old.clone();
            apply(&mut result, &edits).expect("the edits fit the tree");
            assert_eq!(conform(&result), conform(&new), "{edits:?}");
            // Over a canonical value, the result is the new value exactly.
            let canonical = conform(&old);
            let edits = diff_rich(&canonical, &new);
            let mut result = canonical;
            apply(&mut result, &edits).expect("the edits fit the tree");
            normalize(&mut result);
            assert_eq!(result, conform(&new), "{edits:?}");
            assert_eq!(
                diff_rich(&result, &new),
                vec![],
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
        let edited = diff_plain(&new, &format!("{}!", plain_text(&new)));
        apply(&mut new, &edited).expect("the edits fit the tree");
        check("small change", &(&old, &new), || {
            let edits = diff_rich(&old, &new);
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
            let edits = diff_plain(&old, &new);
            let mut result = old.clone();
            apply(&mut result, &edits).expect("the edits fit the tree");
            assert_eq!(plain_text(&result), new, "{edits:?}");
            assert_eq!(
                diff_plain(&result, &new),
                vec![],
                "a second write writes nothing"
            );
        });
    }
}
