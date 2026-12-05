//! Plain text, mentions, and references read from the tree, and the
//! editor's `ProseMirror` JSON both ways (DR-0068 (a), (b), (g)).

use planrs_richtext::{
    Attrs, Limits, Node, Parsed, PmError, Reference, conform, from_pm_json, from_pm_json_str,
    literal, mentions, names_json, parse, plain_text, references, serialize, to_pm_json,
};
use serde_json::{Value, json};

fn tree(inner: &str) -> Vec<Node> {
    match parse(
        &format!("<rich-text v=\"1\">{inner}</rich-text>"),
        Limits::BODY,
    ) {
        Ok(Parsed::RichText(nodes)) => nodes,
        other => panic!("not rich text: {other:?} for {inner}"),
    }
}

#[test]
fn plain_text_breaks_lines_between_blocks_and_at_br() {
    // FR-COLLAB-045
    assert_eq!(
        plain_text(&tree("<p>a<b>b</b></p><p>c<br/>d</p>")),
        "ab\nc\nd"
    );
    assert_eq!(plain_text(&tree("<p>a</p><p/><p>b</p>")), "a\n\nb");
    assert_eq!(
        plain_text(&tree(
            r#"<h level="2">T</h><ul><li><p>x</p><ol start="1"><li><p>y</p></li></ol></li></ul><quote><p>q</p></quote><pre>l1
l2</pre>"#
        )),
        "T\nx\ny\nq\nl1\nl2"
    );
    assert_eq!(plain_text(&tree("<p>a</p><hr/><p>b</p>")), "a\nb");
    assert_eq!(plain_text(&[]), "");
}

#[test]
fn atoms_read_as_what_they_show() {
    assert_eq!(
        plain_text(&tree(
            r#"<p>hi <mention label="Ann" user="u1"/>, see <ref doc="d" label="Plan"/>.</p>"#
        )),
        "hi @Ann, see Plan."
    );
    assert_eq!(
        plain_text(&tree(r#"<p><mention user="u1"/><ref doc="d"/></p>"#)),
        "@"
    );
}

#[test]
fn every_element_of_kind_inline_or_atom_reads_as_text() {
    // The plain-text reader names each element of kind inline or atom (a
    // mention shows `@` before its label): one the vocabulary gains without
    // a reading there would read as nothing, as an unlisted element that
    // holds nothing does. Each, its attributes of their type, also stays
    // itself through conform.
    let names = names_json();
    let elements = names["elements"].as_object().expect("elements");
    let paragraph = |name: &str, attrs: Attrs| {
        vec![Node::element(
            "p",
            Attrs::new(),
            vec![Node::element(name, attrs, vec![])],
        )]
    };
    let mut inline = 0;
    for (name, element) in elements {
        if !matches!(element["kind"].as_str(), Some("inline" | "atom")) {
            continue;
        }
        inline += 1;
        let attrs: Attrs = element["attributes"]
            .as_object()
            .expect("attributes")
            .iter()
            .map(|(key, attr)| {
                let value = match attr["type"].as_str() {
                    Some("number") => attr["min"].clone(),
                    _ => attr["oneOf"].get(0).cloned().unwrap_or_else(|| json!("L")),
                };
                (key.clone(), value)
            })
            .collect();
        let value = paragraph(name, attrs);
        assert!(!plain_text(&value).is_empty(), "{name} reads as nothing");
        assert_eq!(conform(&value), value, "{name}");
    }
    assert_eq!(inline, 3, "br, mention, ref");
    assert_eq!(plain_text(&paragraph("x-atom", Attrs::new())), "");
}

#[test]
fn unknown_content_reads_as_its_text() {
    // FR-COLLAB-063: an unknown element is its text; an unknown attribute
    // or mark is ignored.
    assert_eq!(
        plain_text(&tree(
            r#"<p future="1">a<aside>b<br/>c</aside><_-sup>2</_-sup></p><figure><p>x</p><p>y</p></figure><figure/>"#
        )),
        "ab\nc2\nx\ny"
    );
    // Text between blocks reads as a paragraph of its own.
    assert_eq!(
        plain_text(&tree("stray<b>bold</b><p>p</p>")),
        "straybold\np"
    );
}

#[test]
fn mentions_are_member_ids_never_labels() {
    // FR-COLLAB-045
    let nodes = tree(concat!(
        r#"<p><mention label="Ann" user="u1"/> and <mention label="Bob" user="u2"/></p>"#,
        r#"<ul><li><p><mention label="Ann again" user="u1"/></p></li></ul>"#,
        r#"<pre><mention label="code" user="u3"/></pre>"#,
        r#"<aside><p><mention label="unknown" user="u4"/></p></aside>"#,
        r#"<p><mention label="no id"/><mention user="" label="empty"/></p>"#,
        r#"<mention label="between" user="u5"/>"#,
    ));
    assert_eq!(mentions(&nodes), vec!["u1", "u2", "u5"]);
    assert_eq!(mentions(&conform(&nodes)), mentions(&nodes));
}

#[test]
fn references_carry_page_block_and_property() {
    // FR-COLLAB-045
    let nodes = tree(concat!(
        r#"<p><ref doc="d1" label="Page"/><ref doc="d1" label="Again"/></p>"#,
        r#"<h level="1"><ref doc="d2" label="S" section="s1"/></h>"#,
        r#"<quote><p><ref doc="d3" label="P" property="Status"/></p></quote>"#,
        r#"<p><ref label="no doc"/></p>"#,
    ));
    assert_eq!(
        references(&nodes),
        vec![
            Reference {
                doc: "d1".into(),
                section: None,
                property: None,
                path: None
            },
            Reference {
                doc: "d2".into(),
                section: Some("s1".into()),
                property: None,
                path: None
            },
            Reference {
                doc: "d3".into(),
                section: None,
                property: Some("Status".into()),
                path: None
            },
        ]
    );
    assert_eq!(references(&conform(&nodes)), references(&nodes));
}

fn reference(property: Option<&str>, path: Option<&str>) -> Reference {
    Reference {
        doc: "d".into(),
        section: None,
        property: property.map(Into::into),
        path: path.map(Into::into),
    }
}

#[test]
fn references_carry_each_distinct_path_once() {
    // FR-COLLAB-077: two refs to two keys of one property are two
    // references, two to one key are one, and the whole property is a
    // third.
    let nodes = tree(concat!(
        r#"<p><ref doc="d" label="A" path="/a" property="p1"/>"#,
        r#"<ref doc="d" label="B" path="/b" property="p1"/>"#,
        r#"<ref doc="d" label="A again" path="/a" property="p1"/></p>"#,
        r#"<p><ref doc="d" label="Whole" property="p1"/>"#,
        r#"<ref doc="d" label="Empty is absent" path="" property="p1"/></p>"#,
    ));
    assert_eq!(
        references(&nodes),
        vec![
            reference(Some("p1"), Some("/a")),
            reference(Some("p1"), Some("/b")),
            reference(Some("p1"), None),
        ]
    );
    assert_eq!(references(&conform(&nodes)), references(&nodes));
}

#[test]
fn a_path_is_read_only_beside_a_property() {
    // FR-COLLAB-078: a `path` without a `property` is ignored; the `ref`
    // reads as a reference to its page or block.
    let nodes = tree(concat!(
        r#"<p><ref doc="d" label="Page" path="/a"/>"#,
        r#"<ref doc="d" label="Page again"/></p>"#,
    ));
    assert_eq!(references(&nodes), vec![reference(None, None)]);
    assert_eq!(reference(None, None).keys(), Some(vec![]));
}

#[test]
fn a_path_names_dictionary_keys_or_no_value() {
    // DR-0068 (l): a JSON Pointer of dictionary keys; a malformed one
    // names no value, and the reference reads as missing.
    let keys = |path: &str| reference(Some("p"), Some(path)).keys();
    let owned = |keys: &[&str]| Some(keys.iter().map(|key| (*key).to_owned()).collect());
    assert_eq!(reference(Some("p"), None).keys(), Some(vec![]));
    assert_eq!(keys("/a"), owned(&["a"]));
    assert_eq!(keys("/a/b c"), owned(&["a", "b c"]));
    assert_eq!(keys("/a~1b/~0~01"), owned(&["a/b", "~~1"]));
    assert_eq!(keys("/"), owned(&[""]));
    assert_eq!(keys("//"), owned(&["", ""]));
    // Malformed: no leading `/`, a `~` not followed by `0` or `1` (a `~i`
    // segment included), a `~` at the end, more than 32 segments.
    for malformed in ["a", "a/b", "/~2", "/~i", "/a/~i/b", "/a~", "~0"] {
        assert_eq!(keys(malformed), None, "{malformed}");
    }
    assert_eq!(planrs_richtext::MAX_PATH_SEGMENTS, 32);
    assert_eq!(keys(&"/k".repeat(32)).map(|keys| keys.len()), Some(32));
    assert_eq!(keys(&"/k".repeat(33)), None);
}

#[test]
fn a_path_is_stored_as_written_and_spelled_in_every_form() {
    // FR-COLLAB-069: `path` is an optional string attribute of `ref`, an
    // empty one absent; it is canonical, spelled in the XML, and carried by
    // ProseMirror JSON and the stored shape both ways.
    let xml = r#"<rich-text v="1"><p><ref doc="d" label="L" path="/a~1b/c" property="p"/></p></rich-text>"#;
    let nodes = tree(r#"<p><ref property="p" path="/a~1b/c" doc="d" label="L"/></p>"#);
    assert_eq!(serialize(&nodes), xml);
    assert!(planrs_richtext::is_canonical_v1(
        &nodes,
        planrs_richtext::Scope::Value
    ));
    assert_eq!(conform(&nodes), nodes);
    let pm = to_pm_json(&nodes);
    assert_eq!(
        pm["content"][0]["content"][0],
        json!({ "type": "ref", "attrs": {
            "doc": "d", "section": null, "property": "p", "path": "/a~1b/c", "label": "L"
        } })
    );
    assert_eq!(from_pm_json(&pm, Limits::BODY), Ok(nodes.clone()));
    let stored = planrs_richtext::to_stored_json(&nodes);
    assert_eq!(
        stored[0]["children"][0],
        json!({ "element": "ref", "attrs": {
            "doc": "d", "label": "L", "path": "/a~1b/c", "property": "p"
        } })
    );
    assert_eq!(planrs_richtext::from_stored_json(&stored), Ok(nodes));
    // A malformed path is stored as written: it reads as missing, not as
    // another path.
    let malformed = tree(r#"<p><ref doc="d" label="" path="a~2" property="p"/></p>"#);
    assert_eq!(
        references(&malformed),
        vec![reference(Some("p"), Some("a~2"))]
    );
    assert!(planrs_richtext::is_canonical_v1(
        &malformed,
        planrs_richtext::Scope::Value
    ));
    // An empty path is absent: not stored, spelled, or given to the editor.
    let empty = tree(r#"<p><ref doc="d" label="" path="" property="p"/></p>"#);
    assert_eq!(
        serialize(&empty),
        r#"<rich-text v="1"><p><ref doc="d" label="" property="p"/></p></rich-text>"#
    );
    assert_eq!(
        to_pm_json(&empty)["content"][0]["content"][0]["attrs"]["path"],
        Value::Null
    );
}

#[test]
fn literal_text_is_one_paragraph_with_line_breaks() {
    assert_eq!(
        serialize(&literal("a\nb")),
        "<rich-text v=\"1\"><p>a<br/>b</p></rich-text>"
    );
    assert_eq!(plain_text(&literal("<p>html</p>\n\nx")), "<p>html</p>\n\nx");
    assert_eq!(literal(""), Vec::<Node>::new());
}

#[test]
fn pm_json_uses_the_format_names_and_declares_every_attribute() {
    let nodes = tree(concat!(
        r##"<h level="2">T</h><p align="center">a<b><i>b</i></b><link href="h">l</link><color value="#112233">c</color></p>"##,
        r#"<p><mention label="Ann" user="u1"/><br/><ref doc="d" label="P" section="s"/></p>"#,
        r#"<ol start="1" type="a"><li><p>x</p></li></ol><pre>code</pre><hr/>"#,
    ));
    assert_eq!(
        to_pm_json(&nodes),
        json!({ "type": "doc", "content": [
            { "type": "h", "attrs": { "align": null, "level": 2 }, "content": [{ "type": "text", "text": "T" }] },
            { "type": "p", "attrs": { "align": "center" }, "content": [
                { "type": "text", "text": "a" },
                { "type": "text", "text": "b", "marks": [{ "type": "b" }, { "type": "i" }] },
                { "type": "text", "text": "l", "marks": [{ "type": "link", "attrs": { "href": "h", "title": null } }] },
                { "type": "text", "text": "c", "marks": [{ "type": "color", "attrs": { "value": "#112233" } }] },
            ] },
            { "type": "p", "attrs": { "align": null }, "content": [
                { "type": "mention", "attrs": { "user": "u1", "label": "Ann" } },
                { "type": "br" },
                { "type": "ref", "attrs": { "doc": "d", "section": "s", "property": null, "path": null, "label": "P" } },
            ] },
            { "type": "ol", "attrs": { "start": 1, "type": "a" }, "content": [
                { "type": "li", "content": [{ "type": "p", "attrs": { "align": null }, "content": [{ "type": "text", "text": "x" }] }] },
            ] },
            { "type": "pre", "attrs": { "lang": null }, "content": [{ "type": "text", "text": "code" }] },
            { "type": "hr" },
        ] })
    );
    // Both ways: the JSON reads back as the tree.
    assert_eq!(from_pm_json(&to_pm_json(&nodes), Limits::BODY), Ok(nodes));
    assert_eq!(to_pm_json(&[]), json!({ "type": "doc" }));
}

#[test]
fn pm_json_of_unknown_content_is_what_it_reads_as() {
    // FR-COLLAB-063, FR-COLLAB-064: the editor gets JSON its schema reads.
    let nodes = tree(
        r#"<p future="1">a<aside>b</aside><_-sup>2</_-sup></p><h level="two">t</h><figure><p>x</p></figure>"#,
    );
    assert_eq!(
        to_pm_json(&nodes),
        json!({ "type": "doc", "content": [
            { "type": "p", "attrs": { "align": null }, "content": [{ "type": "text", "text": "ab2" }] },
            { "type": "h", "attrs": { "align": null, "level": 1 }, "content": [{ "type": "text", "text": "t" }] },
            { "type": "p", "attrs": { "align": null }, "content": [{ "type": "text", "text": "x" }] },
        ] })
    );
}

#[test]
fn a_pm_value_nested_too_deep_reads_as_no_mark_or_no_attribute() {
    // DR-0068 (b): inside the text bound, a mark's attributes or an
    // attribute's value nested past 127 levels read as the stored shape
    // reads them: no mark, an absent attribute; at 127 they are kept.
    let nested = |depth: usize| {
        let mut value = json!([]);
        for _ in 1..depth {
            value = json!([value]);
        }
        value
    };
    let doc = |depth: usize| {
        json!({ "type": "doc", "content": [{ "type": "p",
            "attrs": { "x-attr": nested(depth) },
            "content": [{ "type": "text", "text": "a",
                "marks": [{ "type": "x-mark", "attrs": { "v": nested(depth - 1) } }, { "type": "b" }] }] }] })
    };
    let deep = from_pm_json(&doc(128), Limits::BODY).expect("read");
    assert_eq!(deep, tree("<p><b>a</b></p>"));
    let kept = from_pm_json(&doc(127), Limits::BODY).expect("read");
    let Some(Node::Element(p)) = kept.first() else {
        panic!("a paragraph");
    };
    assert!(p.attrs.contains_key("x-attr"));
    let Some(Node::Text(text)) = p.children.first() else {
        panic!("a text");
    };
    assert!(text.runs[0].marks.contains_key("x-mark"));
}

#[test]
fn pm_json_input_keeps_unknown_content_until_conformed() {
    // FR-COLLAB-052: read as written; conform drops it before a write.
    let json = json!({ "type": "doc", "content": [
        { "type": "paragraph", "content": [{ "type": "text", "text": "old name" }] },
        { "type": "p", "attrs": { "align": null, "textAlign": "left" }, "content": [
            { "type": "text", "text": "x", "marks": [{ "type": "bold" }, { "type": "b" }] },
            { "type": "userMention", "attrs": { "userId": "u1", "label": "Ann" } },
        ] },
    ] });
    let nodes = from_pm_json(&json, Limits::BODY).expect("a doc");
    assert_eq!(
        serialize(&nodes),
        r#"<rich-text v="1"><paragraph>old name</paragraph><p textAlign="left"><b><_-bold>x</_-bold></b><userMention label="Ann" userId="u1"/></p></rich-text>"#
    );
    assert_eq!(
        serialize(&conform(&nodes)),
        r#"<rich-text v="1"><p>old name</p><p><b>x</b></p></rich-text>"#
    );
}

#[test]
fn malformed_pm_json_is_refused() {
    assert_eq!(
        from_pm_json(&json!([]), Limits::BODY),
        Err(PmError::Malformed)
    );
    assert_eq!(
        from_pm_json(&json!({ "type": "p" }), Limits::BODY),
        Err(PmError::Malformed)
    );
    assert_eq!(
        from_pm_json(&json!({ "type": "doc", "content": {} }), Limits::BODY),
        Err(PmError::Malformed)
    );
    assert_eq!(
        from_pm_json(
            &json!({ "type": "doc", "content": [{ "text": "no type" }] }),
            Limits::BODY
        ),
        Err(PmError::Malformed)
    );
    assert_eq!(
        from_pm_json(
            &json!({ "type": "doc", "content": [{ "type": "text" }] }),
            Limits::BODY
        ),
        Err(PmError::Malformed)
    );
    assert_eq!(from_pm_json_str("{", Limits::BODY), Err(PmError::Malformed));
    let big = format!("\"{}\"", "x".repeat(planrs_richtext::MAX_FIELD_BYTES));
    assert_eq!(from_pm_json_str(&big, Limits::BODY), Err(PmError::TooLarge));
    // Deeper than a stored tree may nest.
    let mut deep = json!({ "type": "p" });
    for _ in 0..120 {
        deep = json!({ "type": "quote", "content": [deep] });
    }
    assert_eq!(
        from_pm_json(&json!({ "type": "doc", "content": [deep] }), Limits::BODY),
        Err(PmError::TooDeep)
    );
}
