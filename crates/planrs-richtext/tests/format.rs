//! The XML text form, the tree, the canonical serializer, conformance, and
//! the validator (DR-0068 (a), (b), (g)).

use planrs_richtext::{
    Attrs, Limits, MAX_FIELD_BYTES, Node, Parsed, Scope, TooLarge, conform, depth,
    from_stored_json, is_canonical_v1, names_json, parse, plain_text, serialize, to_stored_json,
};
use serde_json::{Value, json};

fn doc(inner: &str) -> String {
    format!("<rich-text v=\"1\">{inner}</rich-text>")
}

fn tree(xml: &str) -> Vec<Node> {
    match parse(xml, Limits::BODY) {
        Ok(Parsed::RichText(nodes)) => nodes,
        other => panic!("not rich text: {other:?} for {xml}"),
    }
}

fn tree_json(inner: &str) -> Value {
    flat(&tree(&doc(inner)))
}

/// A tree as JSON with each run listed as `{ "text", "marks" }` in its
/// element's children, so the expectations read flatly.
fn flat(nodes: &[Node]) -> Value {
    let mut out = Vec::new();
    for node in nodes {
        match node {
            Node::Text(text) => {
                for run in &text.runs {
                    let mut object = serde_json::Map::new();
                    object.insert("text".into(), json!(run.text));
                    if !run.marks.is_empty() {
                        object.insert("marks".into(), json!(run.marks));
                    }
                    out.push(Value::Object(object));
                }
            }
            Node::Element(element) => {
                let mut object = serde_json::Map::new();
                object.insert("element".into(), json!(element.name));
                if !element.attrs.is_empty() {
                    object.insert("attrs".into(), json!(element.attrs));
                }
                if !element.children.is_empty() {
                    object.insert("children".into(), flat(&element.children));
                }
                out.push(Value::Object(object));
            }
        }
    }
    Value::Array(out)
}

fn literal(xml: &str) -> bool {
    matches!(parse(xml, Limits::BODY), Ok(Parsed::Literal(_)))
}

/// Canonical XML parses and serializes back to itself.
fn round_trips(inner: &str) {
    let xml = doc(inner);
    assert_eq!(serialize(&tree(&xml)), xml, "canonical form of {inner}");
}

#[test]
fn every_block_and_its_attributes_parse_typed() {
    assert_eq!(
        tree_json(r#"<p>a</p><p align="center">b</p>"#),
        json!([
            { "element": "p", "children": [{ "text": "a" }] },
            { "element": "p", "attrs": { "align": "center" }, "children": [{ "text": "b" }] },
        ])
    );
    assert_eq!(
        tree_json(r#"<h level="3" align="right">t</h>"#),
        json!([{ "element": "h", "attrs": { "level": 3, "align": "right" }, "children": [{ "text": "t" }] }])
    );
    assert_eq!(
        tree_json(r#"<ol start="0" type="i"><li><p>x</p></li></ol>"#),
        json!([{ "element": "ol", "attrs": { "start": 0, "type": "i" }, "children": [
            { "element": "li", "children": [{ "element": "p", "children": [{ "text": "x" }] }] }
        ] }])
    );
    assert_eq!(
        tree_json(
            r#"<ul><li><p>x</p><ul><li><p>y</p></li></ul></li></ul><quote><p>q</p></quote><pre lang="rust">fn</pre><hr/>"#
        ),
        json!([
            { "element": "ul", "children": [{ "element": "li", "children": [
                { "element": "p", "children": [{ "text": "x" }] },
                { "element": "ul", "children": [{ "element": "li", "children": [
                    { "element": "p", "children": [{ "text": "y" }] }
                ] }] }
            ] }] },
            { "element": "quote", "children": [{ "element": "p", "children": [{ "text": "q" }] }] },
            { "element": "pre", "attrs": { "lang": "rust" }, "children": [{ "text": "fn" }] },
            { "element": "hr" },
        ])
    );
}

#[test]
fn an_always_stored_attribute_left_out_takes_its_default() {
    assert_eq!(
        tree_json("<h>t</h><ol><li><p/></li></ol>"),
        json!([
            { "element": "h", "attrs": { "level": 1 }, "children": [{ "text": "t" }] },
            { "element": "ol", "attrs": { "start": 1 }, "children": [{ "element": "li", "children": [{ "element": "p" }] }] },
        ])
    );
    assert_eq!(
        tree_json(r#"<p><mention user="u1"/><ref doc="d1"/></p>"#),
        json!([{ "element": "p", "children": [
            { "element": "mention", "attrs": { "user": "u1", "label": "" } },
            { "element": "ref", "attrs": { "doc": "d1", "label": "" } },
        ] }])
    );
    // The canonical form spells the default.
    assert_eq!(
        serialize(&tree(&doc("<h>t</h>"))),
        doc(r#"<h level="1">t</h>"#)
    );
}

#[test]
fn atoms_hold_their_attributes() {
    assert_eq!(
        tree_json(
            r#"<p>a<br/>b<mention user="u1" label="Ann"/><ref doc="d" section="s" property="p" label="Page"/></p>"#
        ),
        json!([{ "element": "p", "children": [
            { "text": "a" },
            { "element": "br" },
            { "text": "b" },
            { "element": "mention", "attrs": { "user": "u1", "label": "Ann" } },
            { "element": "ref", "attrs": { "doc": "d", "section": "s", "property": "p", "label": "Page" } },
        ] }])
    );
}

#[test]
fn every_mark_alone_and_nested_is_a_complete_value() {
    assert_eq!(
        tree_json("<p><b>b</b><i>i</i><u>u</u><s>s</s><code>c</code></p>"),
        json!([{ "element": "p", "children": [
            { "text": "b", "marks": { "b": {} } },
            { "text": "i", "marks": { "i": {} } },
            { "text": "u", "marks": { "u": {} } },
            { "text": "s", "marks": { "s": {} } },
            { "text": "c", "marks": { "code": {} } },
        ] }])
    );
    assert_eq!(
        tree_json(
            r##"<p><link href="https://x"><color value="#ff0000"><b>x</b></color></link></p>"##
        ),
        json!([{ "element": "p", "children": [
            { "text": "x", "marks": {
                "link": { "href": "https://x", "title": null },
                "color": { "value": "#ff0000" },
                "b": {},
            } },
        ] }])
    );
    assert_eq!(
        tree_json(r#"<p><link href="h" title="t">x</link></p>"#),
        json!([{ "element": "p", "children": [
            { "text": "x", "marks": { "link": { "href": "h", "title": "t" } } },
        ] }])
    );
}

#[test]
fn marks_nest_in_one_canonical_order() {
    // Written inside out, spelled outermost first: link, color, b, i, u, s.
    let written = doc(
        r##"<p><s><u><i><b><color value="#00ff00"><link href="h">x</link></color></b></i></u></s></p>"##,
    );
    let canonical = doc(
        r##"<p><link href="h"><color value="#00ff00"><b><i><u><s>x</s></u></i></b></color></link></p>"##,
    );
    assert_eq!(serialize(&tree(&written)), canonical);
    round_trips(
        r##"<p><link href="h"><color value="#00ff00"><b><i><u><s>x</s></u></i></b></color></link></p>"##,
    );
    // Adjacent runs with equal marks merge; a shared outer mark stays open.
    assert_eq!(
        serialize(&tree(&doc("<p><b>a</b><b>b</b><b><i>c</i></b>d</p>"))),
        doc("<p><b>ab<i>c</i></b>d</p>")
    );
}

// FR-COLLAB-043: the canonical form spells only the format.
#[test]
fn canonical_forms_round_trip() {
    for inner in [
        "<p>plain</p>",
        r#"<p align="center">c</p>"#,
        r#"<h align="right" level="6">t</h>"#,
        r#"<ol start="3" type="A"><li><p>x</p></li></ol>"#,
        "<ul><li><p>a</p><quote><p>q</p></quote></li></ul>",
        "<pre>let x = 1;\n  y</pre>",
        r#"<pre lang="rust">fn</pre>"#,
        "<hr/>",
        "<p/>",
        r#"<p>a<br/>b<mention label="Ann" user="u1"/>c<ref doc="d" label="L" property="p" section="s"/></p>"#,
        r#"<p><link href="h" title="t">x</link><code>c</code></p>"#,
        "<p>&amp;&lt;&gt;&quot;'</p>",
        r#"<p><mention label="&quot;A&amp;B&quot;" user="u"/></p>"#,
    ] {
        round_trips(inner);
    }
    assert_eq!(serialize(&[]), "<rich-text v=\"1\"/>");
    assert_eq!(tree("<rich-text v=\"1\"/>"), Vec::<Node>::new());
}

#[test]
fn whitespace_between_blocks_is_formatting_and_text_keeps_its_own() {
    let pretty = "\n<rich-text v=\"1\">\n  <p> a </p>\n  <ul>\n    <li><p>b</p></li>\n  </ul>\n</rich-text>\n";
    assert_eq!(
        serialize(&tree(pretty)),
        doc("<p> a </p><ul><li><p>b</p></li></ul>")
    );
    // A stored run of only whitespace between blocks is spelled so that it
    // is read back.
    let stored = vec![Node::text("  "), Node::element("hr", Attrs::new(), vec![])];
    let xml = serialize(&stored);
    assert_eq!(xml, doc("&#x20;&#x20;<hr/>"));
    assert_eq!(tree(&xml), stored);
}

#[test]
fn unknown_content_is_kept_by_parse_and_serialize() {
    // FR-COLLAB-050: an unknown element, attribute, and mark, a suffixed
    // mark key, and a known attribute of the wrong type stay as stored.
    let inner = r#"<p future="1">a<_-sup>2</_-sup><b--x1y2>c</b--x1y2><widget-x id="w"><p>in</p></widget-x></p><h level="two">t</h><aside><p>x</p></aside>"#;
    let nodes = tree(&doc(inner));
    assert_eq!(
        flat(&nodes),
        json!([
            { "element": "p", "attrs": { "future": "1" }, "children": [
                { "text": "a" },
                { "text": "2", "marks": { "sup": {} } },
                { "element": "b--x1y2", "children": [{ "text": "c" }] },
                { "element": "widget-x", "attrs": { "id": "w" }, "children": [
                    { "element": "p", "children": [{ "text": "in" }] }
                ] },
            ] },
            // A known attribute of the wrong type reads as its default.
            { "element": "h", "attrs": { "level": 1 }, "children": [{ "text": "t" }] },
            { "element": "aside", "children": [{ "element": "p", "children": [{ "text": "x" }] }] },
        ])
    );
    // A known attribute of the wrong type reads as its default and is not
    // spelled; everything the format does not list is (FR-COLLAB-064).
    assert_eq!(
        serialize(&nodes),
        doc(
            r#"<p future="1">a<_-sup>2</_-sup><b--x1y2>c</b--x1y2><widget-x id="w"><p>in</p></widget-x></p><h level="1">t</h><aside><p>x</p></aside>"#
        )
    );
    assert_eq!(conform(&tree(&serialize(&nodes))), conform(&nodes));
    // A suffixed key of a known mark, as the binding writes it, is spelled
    // as a mark the format does not list.
    let suffixed = vec![Node::element(
        "p",
        Attrs::new(),
        vec![Node::marked("x", [("b--abc".to_owned(), json!({}))].into())],
    )];
    let xml = serialize(&suffixed);
    assert_eq!(xml, doc("<p><_-b--abc>x</_-b--abc></p>"));
    assert_eq!(tree(&xml), suffixed);
}

#[test]
fn anything_but_a_rich_text_document_is_literal_text() {
    // FR-COLLAB-046
    for input in [
        "",
        "plain",
        "<p>html</p>",
        "<b>bold</b>",
        "<rich-text>no version</rich-text>",
        "<rich-text v=\"2\"><p>x</p></rich-text>",
        "<rich-text v=\"1\" x=\"y\"><p>x</p></rich-text>",
        "text <rich-text v=\"1\"><p>x</p></rich-text>",
        "<rich-text v=\"1\"><p>x</p></rich-text> after",
        "<rich-text v=\"1\"><p>x</p></rich-text><p>second</p>",
    ] {
        assert!(literal(input), "{input:?} should be literal");
    }
}

#[test]
fn malformed_documents_read_whole_as_literal_text() {
    // NFR-RELIABILITY-031: all or nothing, under a v1 root too.
    for inner in [
        "<p>unclosed",
        "<p>a</q>",
        "<p>a & b</p>",
        "<p>&nbsp;</p>",
        "<p>&#xZZ;</p>",
        "<p>&#1114112;</p>",
        "<p>&amp</p>",
        "<p>a < b</p>",
        "<p a=1>x</p>",
        "<p a=\"1\"a=\"2\">x</p>",
        "<p a=\"1\" a=\"2\">x</p>",
        "<p a=\"<\">x</p>",
        "<!-- comment --><p>x</p>",
        "<![CDATA[x]]>",
        "<?pi x?>",
        "<b><i>x</b></i>",
        "<p>x</p></rich-text><p>",
        "<1p>x</1p>",
        "<p><mark:x>x</mark:x></p>",
        "<_70>x</p>",
        "<_70>x</_70>",
        "<p><_-_>x</_-_></p>",
        "<p _61lign=\"center\">x</p>",
        "<xmlfoo>x</xmlfoo>",
        "<p xmlns=\"x\">x</p>",
        "<p><_--k json=\"{&quot;a&quot;:&quot;b&quot;}\">x</_--k></p>",
        "<p><_--k json=\"nope\">x</_--k></p>",
        "<p><_-k>x</_-K></p>",
        "<p>&#x110000;</p>",
        "<p><_2b>x</_2b></p>",
        "<p><_ZZ>x</_ZZ></p>",
        "<p><_FF>x</_FF></p>",
        "<p><a.b>x</a.b></p>",
        "<p><é>x</é></p>",
        "<p>\u{1}</p>",
        "<p>&#1;</p>",
        "<p>&#xFFFE;</p>",
        "</p>",
    ] {
        let xml = doc(inner);
        assert!(literal(&xml), "{xml:?} should be literal");
    }
    assert!(literal("<rich-text v=\"1\">"));
    assert!(literal("<rich-text v=\"1\""));
}

#[test]
fn character_references_are_read() {
    assert_eq!(
        tree_json("<p>&#65;&#x42;&#x1F600;&apos;&quot;</p>"),
        json!([{ "element": "p", "children": [{ "text": "AB\u{1F600}'\"" }] }])
    );
    assert_eq!(
        tree_json("<p t='a&amp;b \"q\"'>x</p>"),
        json!([{ "element": "p", "attrs": { "t": "a&b \"q\"" }, "children": [{ "text": "x" }] }])
    );
}

#[test]
fn a_document_deeper_than_its_place_allows_is_literal_text() {
    // NFR-RELIABILITY-031: the depth allowed is MAX_TYPE_DEPTH less the
    // containers above the value.
    let nested = |levels: usize| {
        let mut xml = String::new();
        for _ in 0..levels {
            xml.push_str("<quote>");
        }
        xml.push_str("<p>x</p>");
        for _ in 0..levels {
            xml.push_str("</quote>");
        }
        doc(&xml)
    };
    // `levels` quotes, a p, and its text: levels + 2 deep.
    let body = Limits::BODY.max_depth;
    let fits = tree(&nested(body - 2));
    assert_eq!(depth(&fits), body);
    assert!(literal(&nested(body - 1)));
    let label = Limits::LABEL.max_depth;
    assert!(matches!(
        parse(&nested(label - 2), Limits::LABEL),
        Ok(Parsed::RichText(_))
    ));
    assert!(matches!(
        parse(&nested(label - 1), Limits::LABEL),
        Ok(Parsed::Literal(_))
    ));
    // Thirty thousand levels are read without recursion, as literal text.
    let deep = "<quote>".repeat(30_000);
    assert!(literal(&doc(&deep)));
}

#[test]
fn any_number_of_marks_on_one_run_reads_back() {
    // No nesting limit of its own: the mark budget bounds what marks cost.
    let marks: planrs_richtext::Marks = (0..200)
        .map(|n| (format!("m{n}"), json!({ "k": "v" })))
        .collect();
    let stored = vec![Node::element(
        "p",
        Attrs::new(),
        vec![Node::marked("x", marks)],
    )];
    assert_eq!(tree(&serialize(&stored)), stored);
}

#[test]
fn input_over_the_size_limit_is_refused() {
    // NFR-RELIABILITY-031: refused, neither markup nor text.
    let big = "x".repeat(MAX_FIELD_BYTES + 1);
    assert_eq!(parse(&big, Limits::BODY), Err(TooLarge));
    let at_limit = "x".repeat(MAX_FIELD_BYTES);
    assert_eq!(
        parse(&at_limit, Limits::BODY),
        Ok(Parsed::Literal(at_limit.clone()))
    );
}

#[test]
fn conform_reads_input_as_the_format_holds_it() {
    // FR-COLLAB-052, FR-COLLAB-063, FR-COLLAB-064
    let input = tree(&doc(concat!(
        r#"<p future="1" align="left">a<_-sup>2</_-sup><aside>in<br/>side</aside></p>"#,
        r#"<h level="two">t</h><h level="9">u</h><ol start="-1" type="x"><p>loose</p></ol>"#,
        r#"<p><link>no href</link><color value="red">no colour</color><_-b--q>bold</_-b--q><b--q>el</b--q><code><b>c</b></code></p>"#,
        r#"<pre><b>x</b><br/>y</pre><li><p>alone</p></li>stray<mention label="Ann"/>"#,
        r#"<aside><p>a</p><p>b</p></aside><empty/>"#,
    )));
    let conformed = conform(&input);
    assert_eq!(
        serialize(&conformed),
        doc(concat!(
            "<p>a2in<br/>side</p>",
            r#"<h level="1">t</h><h level="1">u</h><ol start="1"><li><p>loose</p></li></ol>"#,
            "<p>no hrefno colour<b>bold</b>el<code>c</code></p>",
            "<pre>x\ny</pre><p>alone</p><p>stray@Ann</p>",
            "<p>a<br/>b</p>",
        ))
    );
    assert!(is_canonical_v1(&conformed, Scope::Value));
    assert!(!is_canonical_v1(&input, Scope::Value));
}

// FR-COLLAB-043: only the format's names, attributes, and marks, of their
// types, pass the validator.
#[test]
fn the_validator_accepts_only_the_format() {
    let ok = |inner: &str| is_canonical_v1(&tree(&doc(inner)), Scope::Value);
    assert!(ok(
        r#"<p>a<b>b</b></p><h level="2">h</h><ol start="1"><li><p>x</p></li></ol><hr/>"#
    ));
    assert!(ok(
        r#"<p><link href="h">x</link><mention label="" user="u"/></p>"#
    ));
    // Adjacent and empty runs are allowed.
    let mut runs = tree(&doc("<p>a</p>"));
    if let Some(Node::Element(p)) = runs.first_mut() {
        p.children.push(Node::text("b"));
        p.children.push(Node::text(""));
    }
    assert!(is_canonical_v1(&runs, Scope::Value));
    for inner in [
        "<aside/>",
        r#"<p future="1">x</p>"#,
        "<ul><li><ul><li><p>x</p></li></ul></li></ul>",
        "<ul><p>x</p></ul>",
        "<li><p>x</p></li>",
        "<pre><b>x</b></pre>",
        "<pre><br/></pre>",
        "<p><code><b>x</b></code></p>",
        "<p><_-sup>x</_-sup></p>",
        "<p><b--x>x</b--x></p>",
        "<p><mention/></p>",
        "<p><mention user=\"\"/></p>",
        "<p><ref label=\"x\"/></p>",
        "<p><br>x</br></p>",
        "stray",
        "<p><p>x</p></p>",
        "<hr>x</hr>",
    ] {
        assert!(!ok(inner), "{inner} should not be canonical");
    }
    // Values of the wrong type, as another client may store them (the
    // parser reads them as their defaults).
    let stored: Vec<Node> = serde_json::from_value(json!([
        { "element": "h", "attrs": { "level": 7 }, "children": [{ "text": [{ "insert": "x" }] }] },
        { "element": "h", "attrs": { "level": "two" }, "children": [{ "text": [{ "insert": "x" }] }] },
        { "element": "p", "attrs": { "align": "left" }, "children": [{ "text": [{ "insert": "x" }] }] },
        { "element": "p", "children": [{ "text": [
            { "insert": "x", "attributes": { "b": { "x": "1" } } },
            { "insert": "y", "attributes": { "color": { "value": "red" } } },
            { "insert": "z", "attributes": { "link": { "href": null, "title": null } } },
        ] }] },
    ]))
    .expect("trees");
    for node in stored {
        assert!(
            !is_canonical_v1(std::slice::from_ref(&node), Scope::Value),
            "{node:?} should not be canonical"
        );
    }
}

#[test]
fn the_validator_checks_bodies_and_labels() {
    let section = |kind: &str, inner: &str| {
        let mut nodes = tree(&doc(inner));
        Node::element(
            "section",
            [
                ("id".to_owned(), json!("s1")),
                ("kind".to_owned(), json!(kind)),
            ]
            .into(),
            std::mem::take(&mut nodes),
        )
    };
    let widget = Node::element(
        "widget",
        [
            ("id".to_owned(), json!("w1")),
            ("kind".to_owned(), json!("table")),
        ]
        .into(),
        vec![],
    );
    let body = vec![
        section("text", "<p>a</p><p>b</p>"),
        widget,
        section("heading", "<h level=\"2\">t</h>"),
    ];
    assert!(is_canonical_v1(&body, Scope::Body));
    assert!(!is_canonical_v1(
        &[section("heading", "<p>a</p>")],
        Scope::Body
    ));
    assert!(!is_canonical_v1(
        &[section("heading", "<h>a</h><h>b</h>")],
        Scope::Body
    ));
    assert!(!is_canonical_v1(
        &[section("other", "<p>a</p>")],
        Scope::Body
    ));
    assert!(!is_canonical_v1(&tree(&doc("<p>a</p>")), Scope::Body));
    let label = |children: Vec<Node>| {
        Node::element("label", [("id".to_owned(), json!("e1"))].into(), children)
    };
    let doc_node = Node::element("doc", Attrs::new(), tree(&doc("<p>x</p>")));
    assert!(is_canonical_v1(
        &[label(vec![doc_node.clone()])],
        Scope::Labels
    ));
    assert!(!is_canonical_v1(&[label(vec![])], Scope::Labels));
    assert!(!is_canonical_v1(
        &[label(vec![doc_node.clone(), doc_node])],
        Scope::Labels
    ));
}

#[test]
fn a_tree_is_json_in_the_stored_shape() {
    // The runs between two elements are one Yjs text.
    let nodes = tree(&doc("<p>a<b>b</b><br/>c</p>"));
    assert_eq!(
        json!(nodes),
        json!([{ "element": "p", "children": [
            { "text": [{ "insert": "a" }, { "insert": "b", "attributes": { "b": {} } }] },
            { "element": "br" },
            { "text": [{ "insert": "c" }] },
        ] }])
    );
    assert_eq!(json!(nodes), to_stored_json(&nodes));
}

#[test]
fn the_stored_shape_groups_runs_into_one_text() {
    let nodes = tree(&doc(r#"<p>a<b>b</b><mention label="A" user="u"/>c</p>"#));
    let stored = to_stored_json(&nodes);
    assert_eq!(
        stored,
        json!([{ "element": "p", "children": [
            { "text": [{ "insert": "a" }, { "insert": "b", "attributes": { "b": {} } }] },
            { "element": "mention", "attrs": { "label": "A", "user": "u" } },
            { "text": [{ "insert": "c" }] },
        ] }])
    );
    assert_eq!(from_stored_json(&stored), Ok(nodes));
}

#[test]
fn names_json_lists_the_vocabulary() {
    let names = names_json();
    assert_eq!(names["version"], 1);
    assert_eq!(
        names["elements"]["h"]["attributes"]["level"]["type"],
        "number"
    );
    assert_eq!(names["elements"]["h"]["attributes"]["level"]["default"], 1);
    assert_eq!(
        names["elements"]["h"]["attributes"]["level"]["alwaysStored"],
        true
    );
    assert_eq!(
        names["elements"]["p"]["attributes"]["align"]["alwaysStored"],
        false
    );
    assert_eq!(
        names["elements"]["mention"]["attributes"]["user"]["required"],
        true
    );
    assert_eq!(
        names["markOrder"],
        json!(["link", "color", "b", "i", "u", "s", "code"])
    );
    // Every element says what it is, so `br`, `mention`, `ref`, and
    // `widget` are told apart.
    let kinds: Vec<(&str, &str)> = [
        ("p", "block"),
        ("hr", "block"),
        ("li", "list-item"),
        ("br", "inline"),
        ("mention", "atom"),
        ("ref", "atom"),
        ("widget", "container"),
        ("doc", "container"),
    ]
    .into();
    for (name, kind) in kinds {
        assert_eq!(names["elements"][name]["kind"], kind, "{name}");
    }
    assert_eq!(
        names["roots"]["text:body"]["holds"],
        json!(["section", "widget"])
    );
    assert_eq!(names["roots"]["text:labels"]["holds"], json!(["label"]));
    assert_eq!(
        names["holdsMeans"]["blocks"],
        "elements of kind block; never one of kind list-item"
    );
    assert_eq!(names["depth"]["body"], 99);
    assert_eq!(names["depth"]["label"], 98);
    for key in ["order", "escapes", "forbidden", "contentRules", "integers"] {
        assert!(!names[key].is_null(), "{key}");
    }
    // FR-COLLAB-069: `ref` names a property by its id, and the value inside
    // it by an optional `path`, an empty one absent.
    let reference = &names["elements"]["ref"]["attributes"];
    assert!(
        reference["property"]["holds"]
            .as_str()
            .is_some_and(|holds| holds.starts_with("a property id"))
    );
    assert_eq!(reference["path"]["type"], "string");
    assert_eq!(reference["path"]["required"], false);
    assert_eq!(reference["path"]["alwaysStored"], false);
    assert_eq!(reference["path"]["emptyIsAbsent"], true);
    assert_eq!(reference["path"]["maxSegments"], 32);
    assert!(
        reference["path"]["holds"]
            .as_str()
            .is_some_and(|holds| holds.starts_with("a JSON Pointer (RFC 6901)"))
    );
    let elements: Vec<&String> = names["elements"]
        .as_object()
        .map_or_else(Vec::new, |o| o.keys().collect());
    let marks: Vec<&String> = names["marks"]
        .as_object()
        .map_or_else(Vec::new, |o| o.keys().collect());
    assert!(
        elements.iter().all(|name| !marks.contains(name)),
        "names and mark keys are disjoint"
    );
    assert_eq!(
        names["names"],
        concat!(
            "ASCII; in the XML, a byte other than a letter, a digit, or - (and a leading digit or -) ",
            "is _HH (two upper-case hex digits), and the empty name is _; ",
            "an element named like a mark, and an element or attribute name that starts with xml ",
            "in any case, has its first byte escaped; ",
            "a mark key the format does not list gets no other escape: it is _- and its escaped bytes, ",
            "with its value's strings as attributes, when its value is an object of strings, ",
            "and _-- and its escaped bytes otherwise, with the value's JSON as its one attribute json ",
            "(U+FFFE and U+FFFF as JSON escapes); ",
            "only a name's canonical spelling is read, and an end tag repeats its start tag",
        )
    );
}

#[test]
fn emoji_and_combining_characters_are_kept_in_text_attributes_and_marks() {
    let inner = r#"<p><link href="https://x/😀"><b>e&#x301;😀</b></link><mention label="Zoë 😀" user="u"/></p>"#;
    let nodes = tree(&doc(inner));
    assert_eq!(
        flat(&nodes),
        json!([{ "element": "p", "children": [
            { "text": "e\u{301}😀", "marks": { "link": { "href": "https://x/😀", "title": null }, "b": {} } },
            { "element": "mention", "attrs": { "label": "Zoë 😀", "user": "u" } },
        ] }])
    );
    assert_eq!(tree(&serialize(&nodes)), nodes);
    // A text counts its UTF-8 bytes as offsets.
    assert!(matches!(Node::text("e\u{301}😀"), Node::Text(text) if text.len() == 7));
}

#[test]
fn names_outside_plain_ascii_are_escaped_and_never_dropped() {
    // FR-COLLAB-050: whatever another client named it, it is spelled and
    // reads back; a name never collides with a mark or with another name.
    let stored = vec![Node::element(
        "p",
        Attrs::new(),
        vec![
            Node::marked(
                "x",
                [("b--aB3+/x=Q".to_owned(), json!({ "k+": "v" }))].into(),
            ),
            Node::element("b", [("data:x".to_owned(), json!("1"))].into(), vec![]),
            Node::element("my_name", Attrs::new(), vec![Node::text("y")]),
            Node::element("日本", [(String::new(), json!("e"))].into(), vec![]),
            Node::element("", Attrs::new(), vec![]),
            Node::element("9lives", Attrs::new(), vec![]),
            Node::element("userMention", Attrs::new(), vec![]),
            Node::marked("z", [(String::new(), json!({}))].into()),
        ],
    )];
    let xml = serialize(&stored);
    assert_eq!(
        xml,
        doc(concat!(
            r#"<p><_-b--aB3_2B_2Fx_3DQ k_2B="v">x</_-b--aB3_2B_2Fx_3DQ><_62 data_3Ax="1"/>"#,
            "<my_5Fname>y</my_5Fname><_E6_97_A5_E6_9C_AC _=\"e\"/><_/><_39lives/><userMention/>",
            "<_->z</_-></p>",
        ))
    );
    assert_eq!(tree(&xml), stored);
    assert!(
        !xml.contains(':'),
        "no namespace prefix a standard parser would refuse"
    );
}

#[test]
fn the_canonical_form_is_xml_a_standard_parser_reads() {
    // Characters XML would normalize are references; characters it
    // forbids are never spelled.
    let stored = vec![Node::element(
        "p",
        Attrs::new(),
        vec![
            Node::text("a\rb\tc\nd\u{1}e\u{FFFF}"),
            Node::element(
                "aside",
                [("t".to_owned(), json!("1\t2\n3\r4\u{2}"))].into(),
                vec![],
            ),
        ],
    )];
    let xml = serialize(&stored);
    assert_eq!(
        xml,
        doc("<p>a&#xD;b\tc\nde<aside t=\"1&#x9;2&#xA;3&#xD;4\"/></p>")
    );
    assert_eq!(
        flat(&tree(&xml)),
        json!([{ "element": "p", "children": [
            { "text": "a\rb\tc\nde" },
            { "element": "aside", "attrs": { "t": "1\t2\n3\r4" } },
        ] }])
    );
    // Input holding a forbidden character, raw or as a reference, is
    // literal text without it.
    for input in [
        doc("<p>a\u{1}b</p>"),
        doc("<p>a&#1;b</p>"),
        doc("<p>&#xFFFE;</p>"),
    ] {
        assert_eq!(
            parse(&input, Limits::BODY),
            Ok(Parsed::Literal(input.replace('\u{1}', "")))
        );
    }
    assert_eq!(plain_text(&stored), "a\rb\tc\nde");
}

#[test]
fn an_empty_optional_string_is_absent_and_integers_are_whole() {
    let stored = vec![
        Node::element(
            "pre",
            [("lang".to_owned(), json!(""))].into(),
            vec![Node::text("x")],
        ),
        Node::element(
            "p",
            Attrs::new(),
            vec![
                Node::marked(
                    "l",
                    [("link".to_owned(), json!({ "href": "h", "title": "" }))].into(),
                ),
                Node::element(
                    "ref",
                    [
                        ("doc".to_owned(), json!("d")),
                        ("section".to_owned(), json!("")),
                        ("label".to_owned(), json!("")),
                    ]
                    .into(),
                    vec![],
                ),
            ],
        ),
        Node::element(
            "h",
            [("level".to_owned(), json!(2.0))].into(),
            vec![Node::text("t")],
        ),
    ];
    let xml = serialize(&stored);
    assert_eq!(
        xml,
        doc(
            r#"<pre>x</pre><p><link href="h">l</link><ref doc="d" label=""/></p><h level="2">t</h>"#
        )
    );
    assert!(!is_canonical_v1(&stored, Scope::Value));
    let conformed = conform(&stored);
    assert!(is_canonical_v1(&conformed, Scope::Value));
    assert_eq!(serialize(&conformed), xml);
    assert_eq!(
        planrs_richtext::references(&stored),
        vec![planrs_richtext::Reference {
            doc: "d".into(),
            section: None,
            property: None,
            path: None
        }]
    );
    let names = names_json();
    assert_eq!(
        names["elements"]["mention"]["attributes"]["user"]["nonEmpty"],
        true
    );
    assert_eq!(
        names["elements"]["pre"]["attributes"]["lang"]["emptyIsAbsent"],
        true
    );
    assert_eq!(
        names["marks"]["color"]["keys"]["value"]["pattern"],
        "^#[0-9a-fA-F]{6}$"
    );
}

#[test]
fn a_value_of_the_wrong_type_is_spelled_as_it_reads_and_kept() {
    // FR-COLLAB-064: a level of "2" reads as 1 and is spelled so; a user of
    // 5 is no mention; handing back what was read writes nothing.
    let stored = vec![
        Node::element(
            "h",
            [("level".to_owned(), json!("2"))].into(),
            vec![Node::text("t")],
        ),
        Node::element(
            "p",
            Attrs::new(),
            vec![
                Node::element(
                    "mention",
                    [
                        ("user".to_owned(), json!(5)),
                        ("label".to_owned(), json!("A")),
                    ]
                    .into(),
                    vec![],
                ),
                Node::marked(
                    "c",
                    [("color".to_owned(), json!({ "value": "red" }))].into(),
                ),
            ],
        ),
    ];
    let xml = serialize(&stored);
    assert_eq!(
        xml,
        doc(r#"<h level="1">t</h><p><mention label="A"/>c</p>"#)
    );
    assert_eq!(planrs_richtext::mentions(&tree(&xml)), Vec::<String>::new());
    assert_eq!(planrs_richtext::diff_rich(&stored, &tree(&xml)), Ok(vec![]));
}

#[test]
fn a_value_too_deep_as_it_reads_is_literal_text() {
    // Text loose in a list reads as a list item's paragraph, two levels
    // deeper: the place the value is written must hold that too.
    let max = Limits::BODY.max_depth;
    let loose = |levels: usize| {
        doc(&format!(
            "{}<ul>x</ul>{}",
            "<quote>".repeat(levels),
            "</quote>".repeat(levels)
        ))
    };
    // `levels` quotes, the ul, and the text: levels + 2 as written, levels
    // + 4 as it reads.
    assert!(matches!(
        parse(&loose(max - 4), Limits::BODY),
        Ok(Parsed::RichText(_))
    ));
    assert!(literal(&loose(max - 3)));
    // A list item in a list item reads as its blocks: no deeper, and every
    // block kept.
    let chain = |levels: usize| {
        doc(&format!(
            "<ul>{}<p>x</p>{}</ul>",
            "<li>".repeat(levels),
            "</li>".repeat(levels)
        ))
    };
    let nodes = tree(&chain(max - 3));
    assert_eq!(plain_text(&conform(&nodes)), "x");
    assert!(depth(&conform(&nodes)) <= max);
}

#[test]
fn reserved_and_odd_names_are_escaped() {
    let stored = vec![Node::element(
        "xmlish",
        [
            ("xmlns".to_owned(), json!("x")),
            ("XmL".to_owned(), json!("y")),
        ]
        .into(),
        vec![Node::marked(
            "t",
            [
                ("-k".to_owned(), json!({})),
                ("flag".to_owned(), json!(true)),
                ("nested".to_owned(), json!({ "a": 1, "b": null })),
            ]
            .into(),
        )],
    )];
    let xml = serialize(&stored);
    assert_eq!(
        xml,
        doc(concat!(
            r#"<_78mlish _58mL="y" _78mlns="x">"#,
            r#"<_-_2Dk><_--flag json="true"><_--nested json="{&quot;a&quot;:1,&quot;b&quot;:null}">t"#,
            "</_--nested></_--flag></_-_2Dk></_78mlish>",
        ))
    );
    assert_eq!(tree(&xml), stored);
}

/// Whether the XML spells a name with an escape, as `names.json`'s
/// `names` states it: a byte other than an ASCII letter, digit, or `-`, a
/// leading digit or `-`, the empty name, and a name starting with `xml` in
/// any case.
fn spelled_with_an_escape(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.is_empty()
        || !bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
        || bytes[0].is_ascii_digit()
        || bytes[0] == b'-'
        || bytes
            .get(..3)
            .is_some_and(|start| start.eq_ignore_ascii_case(b"xml"))
}

#[test]
fn the_vocabulary_adopts_no_reserved_name() {
    // DR-0068 (b), (i): `names.json`'s `reserved` holds for every name the
    // format lists, so the names fixtures and tests give content the format
    // does not list never change meaning.
    let names = names_json();
    let keys = |value: &Value| -> Vec<String> {
        value
            .as_object()
            .map_or_else(Vec::new, |object| object.keys().cloned().collect())
    };
    let elements = keys(&names["elements"]);
    let marks = keys(&names["marks"]);
    assert!(!elements.is_empty() && !marks.is_empty());
    let mut every = Vec::new();
    for element in &elements {
        every.push(("element", element.clone()));
        for attr in keys(&names["elements"][element]["attributes"]) {
            every.push(("attribute", attr));
        }
    }
    for mark in &marks {
        every.push(("mark", mark.clone()));
        for key in keys(&names["marks"][mark]["keys"]) {
            every.push(("mark key", key));
        }
    }
    // The walk reaches attributes and mark keys, not only the top names.
    for (what, name) in [("attribute", "level"), ("mark key", "href")] {
        assert!(
            every.contains(&(what, name.to_owned())),
            "{what} {name} is checked"
        );
    }
    for (what, name) in &every {
        assert!(!name.starts_with("x-"), "{what} {name:?} starts with x-");
        assert!(
            !spelled_with_an_escape(name),
            "{what} {name:?} is spelled with an escape"
        );
    }
    for mark in &marks {
        assert!(
            !elements.contains(mark),
            "a mark named like an element: {mark}"
        );
        assert!(!mark.contains("--"), "a mark key holding --: {mark}");
    }
    for element in &elements {
        assert!(
            !marks.contains(element),
            "an element named like a mark: {element}"
        );
    }
    // The serializer agrees: each listed name is spelled as itself (an
    // attribute on an element the format does not list, which keeps every
    // attribute as written).
    for element in &elements {
        let xml = serialize(&[Node::element(element, Attrs::new(), vec![])]);
        assert!(xml.contains(&format!("<{element}")), "{xml}");
        let attrs: Attrs = keys(&names["elements"][element]["attributes"])
            .into_iter()
            .map(|attr| (attr, json!("v")))
            .collect();
        let xml = serialize(&[Node::element("x-attrs", attrs.clone(), vec![])]);
        for attr in attrs.keys() {
            assert!(xml.contains(&format!(" {attr}=\"v\"")), "{xml}");
        }
    }
    for mark in &marks {
        let value = match mark.as_str() {
            "link" => json!({ "href": "h", "title": null }),
            "color" => json!({ "value": "#000000" }),
            _ => json!({}),
        };
        let xml = serialize(&[Node::element(
            "p",
            Attrs::new(),
            vec![Node::marked("t", [(mark.clone(), value)].into())],
        )]);
        assert!(xml.contains(&format!("<{mark}")), "{xml}");
    }
    // `reserved` states each rule checked above, both directions of the
    // disjointness included.
    let reserved = names["reserved"].as_str().unwrap_or_default();
    for rule in [
        "a name starting with x-",
        "a name the XML spells with an escape",
        "an element named like a mark",
        "a mark named like an element",
        "a mark key holding --",
    ] {
        assert!(reserved.contains(rule), "reserved states {rule:?}");
    }
}

#[test]
fn input_is_normalized_as_xml_normalizes_it() {
    assert_eq!(
        tree_json("<p>a\r\nb\rc&#xD;</p><aside t=\"a\tb\nc\r\nd&#xA;\"/>"),
        json!([
            { "element": "p", "children": [{ "text": "a\nb\nc\r" }] },
            { "element": "aside", "attrs": { "t": "a b c d\n" } },
        ])
    );
    // References with any number of leading zeros.
    assert!(literal(&doc("<p>&#x000;</p>")));
    assert_eq!(
        tree_json("<p>&#x0000000041;&#00000000000000066;</p>"),
        json!([{ "element": "p", "children": [{ "text": "AB" }] }])
    );
}

#[test]
fn a_well_formed_value_past_a_limit_is_refused() {
    // NFR-RELIABILITY-031: refused, never read as literal text.
    let href = "x".repeat(128 * 1024);
    let over = doc(&format!(
        "<p><link href=\"{href}\">{}</link></p>",
        "a<br/>".repeat(20_000)
    ));
    assert!(over.len() <= MAX_FIELD_BYTES);
    assert_eq!(parse(&over, Limits::BODY), Err(TooLarge));
    // Malformed, it is literal text however many marks it would copy.
    let malformed = format!("{}<p>", &over[..over.len() - "</rich-text>".len()]);
    assert!(literal(&malformed));
    // A canonical form past the size limit is refused too.
    let quotes = doc(&format!("<p>{}</p>", "\"".repeat(MAX_FIELD_BYTES / 2)));
    assert_eq!(parse(&quotes, Limits::BODY), Err(TooLarge));
}

#[test]
fn a_stored_whole_float_reads_as_an_integer_and_spells_back() {
    // DR-0068 (b): numbers read from the stored shape as JavaScript holds
    // them, so tree → canonical form → tree is the identity.
    let stored = json!([{ "element": "p", "attrs": { "x-attr": 2.0 }, "children": [{ "text": [
        { "insert": "n", "attributes": { "x-n": [2.0, 3_000_000_000.0, 1.5, 9_007_199_254_740_993_u64] } },
    ] }] }]);
    let nodes = from_stored_json(&stored).expect("a stored tree");
    let Some(Node::Element(p)) = nodes.first() else {
        panic!("a paragraph");
    };
    assert_eq!(p.attrs["x-attr"], json!(2));
    let Some(Node::Text(text)) = p.children.first() else {
        panic!("a text");
    };
    assert_eq!(
        text.runs[0].marks["x-n"],
        json!([2, 3_000_000_000_u64, 1.5, 9_007_199_254_740_992.0])
    );
    assert_eq!(
        tree(&serialize(&nodes))
            .first()
            .and_then(Node::as_element)
            .map(|p| &p.children),
        Some(&p.children)
    );
}

#[test]
fn numbers_are_spelled_as_javascript_spells_them() {
    // DR-0068 (b): each literal is what `String(n)` gives in JavaScript
    // (checked with bun), so a JavaScript implementation spells the same.
    let table: &[(&str, &str)] = &[
        ("5e-324", "5e-324"),
        ("1.7976931348623157e+308", "1.7976931348623157e+308"),
        ("999999999999999900000", "999999999999999900000"),
        ("0.30000000000000004", "0.30000000000000004"),
        ("9223372036854776000", "9223372036854776000"),
        ("1e21", "1e+21"),
        ("1e-7", "1e-7"),
        ("0.000001", "0.000001"),
        ("1.5e-7", "1.5e-7"),
        ("2.5e-7", "2.5e-7"),
        ("123456789012345680000", "123456789012345680000"),
        ("1e300", "1e+300"),
        ("0.1", "0.1"),
        ("100", "100"),
        ("2.0", "2"),
        ("3000000000.0", "3000000000"),
        ("9007199254740993", "9007199254740992"),
        ("-1.5", "-1.5"),
        ("-1e-7", "-1e-7"),
        ("-1e21", "-1e+21"),
        ("-0", "0"),
        ("-0.0", "0"),
    ];
    for (input, javascript) in table {
        let number: serde_json::Number = serde_json::from_str(input).expect("a number");
        assert_eq!(
            planrs_richtext::javascript_number_text(&number),
            *javascript,
            "{input}"
        );
    }
}

#[test]
fn a_listed_mark_spelled_unlisted_reads_as_listed() {
    // DR-0068 (b): every mark the format lists, spelled as a mark it does
    // not list (`_-` with its value's strings, or `_--` with its JSON),
    // reads as the listed mark and is spelled as listed; a value of the
    // wrong type reads as no mark.
    for mark in planrs_richtext::MARK_ORDER {
        let (attrs, json) = match mark {
            "link" => (
                r#" href="h""#,
                r"{&quot;href&quot;:&quot;h&quot;,&quot;title&quot;:null}",
            ),
            "color" => (
                r##" value="#00ff00""##,
                r"{&quot;value&quot;:&quot;#00ff00&quot;}",
            ),
            _ => ("", "{&quot;x&quot;:1}"),
        };
        let listed = tree(&doc(&format!("<p><{mark}{attrs}>x</{mark}></p>")));
        let unlisted = tree(&doc(&format!("<p><_-{mark}{attrs}>x</_-{mark}></p>")));
        assert_eq!(unlisted, listed, "{mark}");
        assert_eq!(serialize(&unlisted), serialize(&listed), "{mark}");
        if mark != "color" {
            let as_json = tree(&doc(&format!(
                r#"<p><_--{mark} json="{json}">x</_--{mark}></p>"#
            )));
            assert_eq!(as_json, listed, "{mark} as json");
        }
        let wrong = tree(&doc(&format!(
            r#"<p><_--{mark} json="true">x</_--{mark}></p>"#
        )));
        assert_eq!(wrong, tree(&doc("<p>x</p>")), "{mark} of the wrong type");
    }
}

#[test]
fn what_parses_spells_back_as_itself() {
    // A mark over many lines that `br`s part is charged once per run
    // whatever the spelling, so the canonical form reads back.
    let href = "h".repeat(200);
    let padded = doc(&format!(
        "<p><link href=\"{href}\">{}</link></p>",
        "&#x61;<br   />".repeat(888)
    ));
    let nodes = tree(&padded);
    let canonical = serialize(&nodes);
    assert!(canonical.len() < padded.len());
    assert_eq!(tree(&canonical), nodes);
    // The same value from ProseMirror JSON.
    let mut content = Vec::new();
    for _ in 0..888 {
        content.push(json!({ "type": "text", "text": "a",
            "marks": [{ "type": "link", "attrs": { "href": href, "title": null } }] }));
        content.push(json!({ "type": "br" }));
    }
    let pm = json!({ "type": "doc", "content": [{ "type": "p", "content": content }] });
    let from_json = planrs_richtext::from_pm_json(&pm, Limits::BODY).expect("within the limits");
    assert_eq!(tree(&serialize(&from_json)), from_json);
}

#[test]
fn unknown_marks_are_ordered_by_key() {
    // The format's marks first, in their order, then the others by key, as
    // attributes are by name, whichever prefix spells them.
    let stored = vec![Node::element(
        "p",
        Attrs::new(),
        vec![Node::marked(
            "t",
            [
                ("z".to_owned(), json!({})),
                ("k".to_owned(), json!(1)),
                ("a".to_owned(), json!({ "v": "w" })),
                ("b".to_owned(), json!({})),
            ]
            .into(),
        )],
    )];
    let xml = serialize(&stored);
    assert_eq!(
        xml,
        doc(r#"<p><b><_-a v="w"><_--k json="1"><_-z>t</_-z></_--k></_-a></b></p>"#)
    );
    assert_eq!(tree(&xml), stored);
}

#[test]
fn a_json_mark_value_holding_a_character_xml_forbids_spells_back() {
    // U+FFFE and U+FFFF are JSON escapes in the json attribute: XML forbids
    // them raw, and the value reads back as stored.
    let stored = vec![Node::element(
        "p",
        Attrs::new(),
        vec![Node::marked(
            "t",
            [(
                "k".to_owned(),
                json!(["\u{FFFE}", { "\u{FFFF}x": "\u{FFFE}\u{FFFF}" }]),
            )]
            .into(),
        )],
    )];
    let xml = serialize(&stored);
    assert!(xml.contains(r"\ufffe") && xml.contains(r"\uffff"), "{xml}");
    assert!(!xml.contains(['\u{FFFE}', '\u{FFFF}']));
    assert_eq!(tree(&xml), stored);
    assert_eq!(
        tree(&doc(r#"<p><_--k json="&quot;a\uFFFEb&quot;">t</_--k></p>"#)),
        vec![Node::element(
            "p",
            Attrs::new(),
            vec![Node::marked(
                "t",
                [("k".to_owned(), json!("a\u{FFFE}b"))].into()
            )],
        )]
    );
}

#[test]
fn a_mark_is_charged_what_it_takes_not_what_it_spells() {
    // `[[],[],…]` spells 3 bytes an array but takes a JSON node each: over
    // many runs it is past the mark budget, though it spells small.
    let arrays = 10_000;
    let value = format!("[{}]", vec!["[]"; arrays].join(","));
    let input = |runs: usize| {
        doc(&format!(
            r#"<p><_--k json="{value}">{}</_--k></p>"#,
            "a<br/>".repeat(runs)
        ))
    };
    let per_run = (arrays + 1) * size_of::<Value>();
    let budget = planrs_richtext::MARK_COPY_FACTOR * MAX_FIELD_BYTES;
    let over = budget / per_run + 1;
    assert!(input(over).len() < MAX_FIELD_BYTES / 4);
    assert_eq!(parse(&input(over), Limits::BODY), Err(TooLarge));
    let under = budget / (per_run + 64) - 1;
    let nodes = tree(&input(under));
    assert_eq!(tree(&serialize(&nodes)), nodes);
}

#[test]
fn a_value_both_too_deep_and_too_large_is_decided_by_what_is_seen_first() {
    // A `"` spells as `&quot;`: 60,000 of them fit the input but not the
    // canonical form.
    let max = Limits::BODY.max_depth;
    let quotes = "\"".repeat(60_000);
    // Too deep only as it reads: refused, as too large.
    let loose = format!(
        "{}<ul>{quotes}</ul>{}",
        "<quote>".repeat(max - 3),
        "</quote>".repeat(max - 3)
    );
    assert_eq!(parse(&doc(&loose), Limits::BODY), Err(TooLarge));
    // Too deep as written: literal text.
    let deep = format!(
        "{}<p>{quotes}</p>{}",
        "<quote>".repeat(max),
        "</quote>".repeat(max)
    );
    assert!(literal(&doc(&deep)));
}

#[test]
fn parsing_adds_to_the_work_counted_around_it() {
    // A parse inside a measure adds its work and resets nothing.
    let old = tree(&doc(&"<p>old</p>".repeat(200)));
    let new = tree(&doc(&"<p>new</p>".repeat(200)));
    let (_, diff) = planrs_richtext::diff_work(|| planrs_richtext::diff_rich(&old, &new));
    let (_, both) = planrs_richtext::diff_work(|| {
        let edits = planrs_richtext::diff_rich(&old, &new);
        let parsed = parse(&doc("<ul>x</ul>"), Limits::BODY);
        (edits, parsed)
    });
    assert!(both > diff, "{both} after a diff of {diff}");
}
