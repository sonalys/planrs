//! The diff of rich text and of plain text into minimal edits, and the
//! edits performed (DR-0068 (f), (g)).

use planrs_richtext::{
    ApplyError, Edit, Limits, MAX_EDITS, Node, Parsed, apply, conform, diff_plain, diff_rich,
    mentions, normalize, parse, plain_text, serialize,
};
use serde_json::json;

fn doc(inner: &str) -> String {
    format!("<rich-text v=\"1\">{inner}</rich-text>")
}

fn tree(inner: &str) -> Vec<Node> {
    match parse(&doc(inner), Limits::BODY) {
        Ok(Parsed::RichText(nodes)) => nodes,
        other => panic!("not rich text: {other:?} for {inner}"),
    }
}

fn applied(old: &[Node], edits: &[Edit]) -> Vec<Node> {
    let mut result = old.to_vec();
    assert_eq!(apply(&mut result, edits), Ok(()), "the edits fit the tree");
    normalize(&mut result);
    result
}

/// Diffs rich text and checks that the edits make the old value read as
/// the new one.
fn rich(old: &str, new: &str) -> (Vec<Edit>, String) {
    let old = tree(old);
    let new = tree(new);
    let edits = diff_rich(&old, &new);
    let result = applied(&old, &edits);
    assert_eq!(
        conform(&result),
        conform(&new),
        "the result reads as the new value"
    );
    (edits, serialize(&result))
}

/// Diffs plain text over rich text and checks the result's plain text.
fn plain(old: &str, new: &str) -> (Vec<Edit>, Vec<Node>) {
    let old = tree(old);
    let edits = diff_plain(&old, new);
    let result = applied(&old, &edits);
    assert_eq!(plain_text(&result), new, "the result's plain text");
    (edits, result)
}

fn insert(parent: &[usize], at: usize, nodes: Vec<Node>) -> Edit {
    Edit::Insert {
        parent: parent.to_vec(),
        at,
        nodes,
    }
}

fn delete(parent: &[usize], at: usize, len: usize) -> Edit {
    Edit::Delete {
        parent: parent.to_vec(),
        at,
        len,
    }
}

#[test]
fn an_equal_value_writes_nothing() {
    // FR-COLLAB-048
    let inner = r#"<h level="2">t</h><p>a<b>b</b><mention label="A" user="u"/></p><ul><li><p>x</p></li></ul>"#;
    assert_eq!(diff_rich(&tree(inner), &tree(inner)), vec![]);
    assert_eq!(diff_plain(&tree(inner), &plain_text(&tree(inner))), vec![]);
}

#[test]
fn text_inserted_deleted_and_replaced_by_characters() {
    // FR-COLLAB-048: only the characters that differ.
    let (edits, _) = rich("<p>hello</p>", "<p>hello world</p>");
    assert_eq!(edits, vec![insert(&[0], 5, vec![Node::text(" world")])]);
    let (edits, _) = rich("<p>hello world</p>", "<p>hello</p>");
    assert_eq!(edits, vec![delete(&[0], 5, 6)]);
    let (edits, result) = rich("<p>the cat sat</p>", "<p>the dog sat</p>");
    assert_eq!(
        edits,
        vec![delete(&[0], 4, 3), insert(&[0], 4, vec![Node::text("dog")])]
    );
    assert_eq!(result, doc("<p>the dog sat</p>"));
}

#[test]
fn marks_change_as_formatting_on_kept_characters() {
    let (edits, result) = rich("<p>hello world</p>", "<p>hello <b>world</b></p>");
    assert_eq!(
        edits,
        vec![Edit::Format {
            parent: vec![0],
            at: 6,
            len: 5,
            marks: [("b".to_owned(), Some(json!({})))].into(),
        }]
    );
    assert_eq!(result, doc("<p>hello <b>world</b></p>"));
    let (edits, _) = rich("<p><b>x</b>y</p>", "<p>xy</p>");
    assert_eq!(
        edits,
        vec![Edit::Format {
            parent: vec![0],
            at: 0,
            len: 1,
            marks: [("b".to_owned(), None)].into(),
        }]
    );
    // A suffixed key reads as its mark, and is what is removed.
    let mut old = tree("<p>x</p>");
    if let Some(Node::Element(p)) = old.first_mut() {
        p.children = vec![Node::marked("x", [("b--q1".to_owned(), json!({}))].into())];
    }
    assert_eq!(diff_rich(&old, &tree("<p><b>x</b></p>")), vec![]);
    assert_eq!(
        diff_rich(&old, &tree("<p>x</p>")),
        vec![Edit::Format {
            parent: vec![0],
            at: 0,
            len: 1,
            marks: [("b--q1".to_owned(), None)].into(),
        }]
    );
}

#[test]
fn attributes_that_differ_are_set() {
    let (edits, _) = rich(r#"<h level="1">t</h>"#, r#"<h level="2">t</h>"#);
    assert_eq!(
        edits,
        vec![Edit::SetAttr {
            node: vec![0],
            name: "level".into(),
            value: json!(2),
        }]
    );
    let (edits, _) = rich(r#"<p align="center">a</p>"#, "<p>ab</p>");
    assert_eq!(
        edits,
        vec![
            insert(&[0], 1, vec![Node::text("b")]),
            Edit::RemoveAttr {
                node: vec![0],
                name: "align".into(),
            },
        ]
    );
}

#[test]
fn blocks_are_inserted_deleted_and_moved_whole() {
    let (edits, _) = rich("<p>a</p><p>c</p>", "<p>a</p><p>b</p><p>c</p>");
    assert_eq!(edits, vec![insert(&[], 1, tree("<p>b</p>"))]);
    let (edits, _) = rich("<p>a</p><p>b</p><p>c</p>", "<p>a</p><p>c</p>");
    assert_eq!(edits, vec![delete(&[], 1, 1)]);
    // A move is one removal and one insertion; the blocks between stay.
    let (edits, result) = rich(
        "<p>a</p><p>b</p><p>c</p><p>d</p>",
        "<p>d</p><p>a</p><p>b</p><p>c</p>",
    );
    assert_eq!(
        edits,
        vec![delete(&[], 3, 1), insert(&[], 0, tree("<p>d</p>"))]
    );
    assert_eq!(result, doc("<p>d</p><p>a</p><p>b</p><p>c</p>"));
    // A block of another name is replaced.
    let (edits, _) = rich("<p>t</p>", r#"<h level="1">t</h>"#);
    assert_eq!(
        edits,
        vec![
            delete(&[], 0, 1),
            insert(&[], 0, tree(r#"<h level="1">t</h>"#))
        ]
    );
}

#[test]
fn containers_are_diffed_inside() {
    let (edits, _) = rich(
        "<ul><li><p>one</p></li><li><p>two</p></li></ul>",
        "<ul><li><p>one</p></li><li><p>twos</p></li><li><p>three</p></li></ul>",
    );
    assert_eq!(
        edits,
        vec![
            insert(
                &[0],
                2,
                tree("<ul><li><p>three</p></li></ul>")
                    .into_iter()
                    .flat_map(|ul| match ul {
                        Node::Element(ul) => ul.children,
                        Node::Text(_) => vec![],
                    })
                    .collect()
            ),
            insert(&[0, 1, 0], 3, vec![Node::text("s")]),
        ]
    );
    let (edits, _) = rich("<quote><p>a</p></quote>", "<quote><p>a</p><p>b</p></quote>");
    assert_eq!(edits, vec![insert(&[0], 1, tree("<p>b</p>"))]);
}

#[test]
fn unknown_content_is_matched_by_its_text_and_kept() {
    // FR-COLLAB-050: a writer that hands back what it read leaves it.
    let stored =
        r#"<p future="1">a<_-sup>2</_-sup><aside>bc</aside>d</p><figure><p>x</p></figure>"#;
    let old = tree(stored);
    assert_eq!(diff_rich(&old, &old), vec![]);
    assert_eq!(diff_rich(&old, &conform(&old)), vec![]);
    assert_eq!(diff_plain(&old, &plain_text(&old)), vec![]);
    // An edit of its text is made inside it.
    let (edits, result) = rich(stored, "<p>a2bXcd</p><p>x</p>");
    assert_eq!(edits, vec![insert(&[0, 2], 1, vec![Node::text("X")])]);
    assert_eq!(
        result,
        doc(r#"<p future="1">a<_-sup>2</_-sup><aside>bXc</aside>d</p><figure><p>x</p></figure>"#)
    );
    let (edits, _) = plain(stored, "a2bYcd\nx");
    assert_eq!(edits, vec![insert(&[0, 2], 1, vec![Node::text("Y")])]);
    // An edit across its edge replaces it whole.
    let (_, result) = rich(stored, "<p>a2bZ</p><p>x</p>");
    assert_eq!(
        result,
        doc(r#"<p future="1">a<_-sup>2</_-sup>bZ</p><figure><p>x</p></figure>"#)
    );
}

#[test]
fn a_diff_past_the_edit_cap_replaces_the_middle() {
    // NFR-RELIABILITY-039: beyond 1,000 edits, the part between the common
    // start and end is one removal and one insertion.
    let count = MAX_EDITS;
    let old = (0..count)
        .map(|n| format!("<p>old {n}</p>"))
        .collect::<Vec<_>>()
        .concat();
    let new = (0..count)
        .map(|n| format!("<p>new {n}</p>"))
        .collect::<Vec<_>>()
        .concat();
    let (edits, _) = rich(
        &format!("<p>first</p>{old}<p>last</p>"),
        &format!("<p>first</p>{new}<p>last</p>"),
    );
    assert_eq!(edits.len(), 2);
    assert_eq!(edits.first(), Some(&delete(&[], 1, count)));
    assert!(
        matches!(edits.get(1), Some(Edit::Insert { at: 1, nodes, .. }) if nodes.len() == count)
    );
    // Under the cap, paired blocks are diffed in place.
    let (edits, _) = rich("<p>a</p><p>b</p>", "<p>a</p><p>c</p>");
    assert_eq!(
        edits,
        vec![delete(&[1], 0, 1), insert(&[1], 0, vec![Node::text("c")])]
    );
}

#[test]
fn plain_text_edits_keep_marks_outside_the_change() {
    // FR-COLLAB-049: inserted characters take the marks before them.
    let (edits, result) = plain("<p>he<b>llo</b> world</p>", "hellooo world");
    assert_eq!(
        edits,
        vec![insert(
            &[0],
            5,
            vec![Node::marked("oo", [("b".to_owned(), json!({}))].into())]
        )]
    );
    assert_eq!(serialize(&result), doc("<p>he<b>llooo</b> world</p>"));
    // After a space without marks, inserted text has none.
    let (_, result) = plain("<p>he<b>llo</b> world</p>", "hello there world");
    assert_eq!(serialize(&result), doc("<p>he<b>llo</b> there world</p>"));
    let (_, result) = plain("<p>a<i>bc</i>d</p>", "abd");
    assert_eq!(serialize(&result), doc("<p>a<i>b</i>d</p>"));
    let (_, result) = plain("<p>ab</p>", "a\nb");
    assert_eq!(serialize(&result), doc("<p>a<br/>b</p>"));
    let (_, result) = plain("<pre>ab</pre>", "a\nb");
    assert_eq!(serialize(&result), doc("<pre>a\nb</pre>"));
}

#[test]
fn a_plain_change_across_blocks_joins_them_into_the_first() {
    let (_, result) = plain(r#"<p>ab</p><h level="1">cd</h><p>e<b>f</b></p>"#, "aXf");
    assert_eq!(serialize(&result), doc("<p>aX<b>f</b></p>"));
    let (_, result) = plain(
        "<ul><li><p>a</p></li><li><p>b</p></li></ul><p>c</p>",
        "ab\nc",
    );
    assert_eq!(
        serialize(&result),
        doc("<ul><li><p>ab</p></li></ul><p>c</p>")
    );
    let (_, result) = plain(
        "<p>a</p><ul><li><p>b</p></li><li><p>c</p></li></ul>",
        "ab\nc",
    );
    assert_eq!(
        serialize(&result),
        doc("<p>ab</p><ul><li><p>c</p></li></ul>")
    );
    let (_, result) = plain("<p>one</p><p>two</p>", "");
    assert_eq!(serialize(&result), doc("<p/>"));
}

#[test]
fn a_plain_change_of_what_an_atom_shows_removes_it_whole() {
    // FR-COLLAB-060
    let stored = r#"<p>hi <mention label="Ann" user="u1"/>!</p>"#;
    let (_, result) = plain(stored, "hi @Bob!");
    assert_eq!(serialize(&result), doc("<p>hi @Bob!</p>"));
    assert_eq!(mentions(&result), Vec::<String>::new());
    // Characters beside it leave it.
    let (_, result) = plain(stored, "hi @Ann!!");
    assert_eq!(mentions(&result), vec!["u1"]);
    let (_, result) = plain(r#"<p><ref doc="d" label="Plan"/> x</p>"#, "Plan x y");
    assert_eq!(
        serialize(&result),
        doc(r#"<p><ref doc="d" label="Plan"/> x y</p>"#)
    );
    let (_, result) = plain(r#"<p><ref doc="d" label="Plan"/> x</p>"#, "Plans x");
    assert_eq!(
        serialize(&result),
        doc(r#"<p><ref doc="d" label="Plan"/>s x</p>"#)
    );
    let (_, result) = plain(r#"<p><ref doc="d" label="Plan"/> x</p>"#, "Flan x");
    assert_eq!(serialize(&result), doc("<p>Flan x</p>"));
}

#[test]
fn plain_text_into_an_empty_value_is_a_paragraph() {
    let (edits, result) = plain("", "a\nb");
    assert_eq!(edits.len(), 1);
    assert_eq!(serialize(&result), doc("<p>a<br/>b</p>"));
    let (_, result) = plain("<hr/>", "x");
    assert_eq!(serialize(&result), doc("<hr/><p>x</p>"));
}

#[test]
fn text_between_blocks_is_replaced_as_a_paragraph() {
    let (_, result) = plain("loose<p>b</p>", "lose\nb");
    assert_eq!(serialize(&result), doc("<p>lose</p><p>b</p>"));
}

#[test]
fn edits_that_do_not_fit_are_refused() {
    let mut nodes = tree("<p>a</p>");
    assert!(apply(&mut nodes, &[delete(&[3], 0, 1)]).is_err());
    assert!(apply(&mut nodes, &[delete(&[0], 0, 5)]).is_err());
    assert!(apply(&mut nodes, &[insert(&[0], 9, vec![])]).is_err());
    assert_eq!(nodes, tree("<p>a</p>"));
}

#[test]
fn positions_count_utf8_bytes_of_runs_and_one_per_element() {
    // The core's Yrs documents count text in UTF-8 bytes (OffsetKind::Bytes):
    // an emoji, a surrogate pair in UTF-16, is 4; a combining acute accent
    // is 2; an element is 1.
    let (edits, _) = rich("<p>a😀b</p>", "<p>a😀Xb</p>");
    assert_eq!(edits, vec![insert(&[0], 5, vec![Node::text("X")])]);
    let (edits, _) = rich("<p>a😀b</p>", "<p>ab</p>");
    assert_eq!(edits, vec![delete(&[0], 1, 4)]);
    let (edits, result) = rich("<p>😀e\u{301}x</p>", "<p><b>😀e\u{301}</b>x</p>");
    assert_eq!(
        edits,
        vec![Edit::Format {
            parent: vec![0],
            at: 0,
            len: 7,
            marks: [("b".to_owned(), Some(json!({})))].into(),
        }]
    );
    assert_eq!(result, doc("<p><b>😀e\u{301}</b>x</p>"));
    // Only the combining mark that changed is replaced.
    let (edits, _) = rich("<p>e\u{301}</p>", "<p>e\u{300}</p>");
    assert_eq!(
        edits,
        vec![
            delete(&[0], 1, 2),
            insert(&[0], 1, vec![Node::text("\u{300}")])
        ]
    );
    let (edits, _) = rich(
        r#"<p>😀<mention label="A" user="u"/>x</p>"#,
        r#"<p>😀<mention label="A" user="u"/>xy</p>"#,
    );
    assert_eq!(edits, vec![insert(&[0], 6, vec![Node::text("y")])]);
}

#[test]
fn plain_diffs_count_utf8_bytes_too() {
    let (edits, _) = plain("<p>he<b>😀</b>y</p>", "he😀😀y");
    assert_eq!(
        edits,
        vec![insert(
            &[0],
            6,
            vec![Node::marked("😀", [("b".to_owned(), json!({}))].into())]
        )]
    );
    let (edits, result) = plain(r#"<p>😀<mention label="A" user="u"/>!</p>"#, "😀@B!");
    assert_eq!(
        edits,
        vec![delete(&[0], 4, 1), insert(&[0], 4, vec![Node::text("@B")])]
    );
    assert_eq!(mentions(&result), Vec::<String>::new());
    let (edits, _) = plain("<p>x<aside>😀a</aside></p>", "x😀ba");
    assert_eq!(edits, vec![insert(&[0, 1], 4, vec![Node::text("b")])]);
    let (_, result) = plain("<p>a😀</p><p>e\u{301}b</p>", "a😀e\u{301}b");
    assert_eq!(serialize(&result), doc("<p>a😀e\u{301}b</p>"));
}

#[test]
fn a_position_inside_a_character_is_refused() {
    let mut nodes = tree("<p>😀</p>");
    assert_eq!(
        apply(&mut nodes, &[insert(&[0], 2, vec![Node::text("x")])]),
        Err(ApplyError::OutOfRange)
    );
    assert_eq!(
        apply(&mut nodes, &[delete(&[0], 0, 3)]),
        Err(ApplyError::OutOfRange)
    );
    assert_eq!(apply(&mut nodes, &[delete(&[0], 0, 4)]), Ok(()));
    assert_eq!(serialize(&nodes), doc("<p/>"));
}

#[test]
fn a_block_the_format_does_not_list_is_edited_inside() {
    // FR-COLLAB-050: unknown content is never deleted by a diff; an edit
    // wholly inside one that holds only runs is made inside it.
    let stored = r#"<p>a</p><aside future="1">hello</aside><p>b</p>"#;
    let (edits, result) = rich(stored, "<p>a</p><p>hello world</p><p>b</p>");
    assert_eq!(edits, vec![insert(&[1], 5, vec![Node::text(" world")])]);
    assert_eq!(
        result,
        doc(r#"<p>a</p><aside future="1">hello world</aside><p>b</p>"#)
    );
    let (edits, result) = plain(stored, "a\nhelp\nb");
    assert_eq!(
        edits,
        vec![delete(&[1], 3, 2), insert(&[1], 3, vec![Node::text("p")])]
    );
    assert_eq!(
        serialize(&result),
        doc(r#"<p>a</p><aside future="1">help</aside><p>b</p>"#)
    );
    // A change that breaks its line, or empties it, puts a paragraph there.
    let (_, result) = plain(stored, "a\nhel\nlo\nb");
    assert_eq!(serialize(&result), doc("<p>a</p><p>hel<br/>lo</p><p>b</p>"));
    let (_, result) = plain(stored, "a\n\nb");
    assert_eq!(serialize(&result), doc("<p>a</p><p/><p>b</p>"));
}
