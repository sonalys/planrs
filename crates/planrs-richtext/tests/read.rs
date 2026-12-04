//! Plain text, mentions, and references read from the tree, and the
//! editor's `ProseMirror` JSON both ways (DR-0068 (a), (b), (g)).

use planrs_richtext::{
    Limits, Node, Parsed, PmError, Reference, conform, from_pm_json, from_pm_json_str, literal,
    mentions, parse, plain_text, references, serialize, to_pm_json,
};
use serde_json::json;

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
                property: None
            },
            Reference {
                doc: "d2".into(),
                section: Some("s1".into()),
                property: None
            },
            Reference {
                doc: "d3".into(),
                section: None,
                property: Some("Status".into())
            },
        ]
    );
    assert_eq!(references(&conform(&nodes)), references(&nodes));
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
                { "type": "ref", "attrs": { "doc": "d", "section": "s", "property": null, "label": "P" } },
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
        r#"<rich-text v="1"><paragraph>old name</paragraph><p textAlign="left"><b><_-bold>x<userMention label="Ann" userId="u1"/></_-bold></b></p></rich-text>"#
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
