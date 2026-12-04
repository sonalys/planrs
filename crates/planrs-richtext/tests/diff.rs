//! The diff of rich text and of plain text into minimal edits, and the
//! edits performed (DR-0068 (f), (g)).

use planrs_richtext::{
    ApplyError, Edit, Limits, MAX_EDITS, Marks, Node, Parsed, apply, conform, diff_plain,
    diff_rich, mentions, normalize, parse, plain_text, serialize,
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
    let Ok(edits) = diff_rich(&old, &new) else {
        panic!("the diff fits the tree");
    };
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
    let Ok(edits) = diff_plain(&old, new) else {
        panic!("the diff fits the tree");
    };
    let result = applied(&old, &edits);
    assert_eq!(plain_text(&result), new, "the result's plain text");
    (edits, result)
}

fn insert_nodes(parent: &[usize], index: usize, nodes: Vec<Node>) -> Edit {
    Edit::InsertNodes {
        parent: parent.to_vec(),
        index,
        nodes,
    }
}

fn remove_nodes(parent: &[usize], index: usize, count: usize) -> Edit {
    Edit::RemoveNodes {
        parent: parent.to_vec(),
        index,
        count,
    }
}

fn insert_marked(text: &[usize], at: usize, insert: &str, marks: Marks) -> Edit {
    Edit::InsertText {
        text: text.to_vec(),
        at,
        insert: insert.to_owned(),
        marks,
    }
}

fn insert_text(text: &[usize], at: usize, insert: &str) -> Edit {
    insert_marked(text, at, insert, Marks::new())
}

fn delete_text(text: &[usize], at: usize, len: usize) -> Edit {
    Edit::DeleteText {
        text: text.to_vec(),
        at,
        len,
    }
}

fn bold() -> Marks {
    [("b".to_owned(), json!({}))].into()
}

#[test]
fn an_equal_value_writes_nothing() {
    // FR-COLLAB-048
    let inner = r#"<h level="2">t</h><p>a<b>b</b><mention label="A" user="u"/></p><ul><li><p>x</p></li></ul>"#;
    assert_eq!(diff_rich(&tree(inner), &tree(inner)), Ok(vec![]));
    assert_eq!(
        diff_plain(&tree(inner), &plain_text(&tree(inner))),
        Ok(vec![])
    );
}

#[test]
fn text_inserted_deleted_and_replaced_by_characters() {
    // FR-COLLAB-048: only the characters that differ.
    let (edits, _) = rich("<p>hello</p>", "<p>hello world</p>");
    // A path of child indexes reaches the paragraph's text: [0, 0].
    assert_eq!(edits, vec![insert_text(&[0, 0], 5, " world")]);
    let (edits, _) = rich("<p>hello world</p>", "<p>hello</p>");
    assert_eq!(edits, vec![delete_text(&[0, 0], 5, 6)]);
    let (edits, result) = rich("<p>the cat sat</p>", "<p>the dog sat</p>");
    assert_eq!(
        edits,
        vec![delete_text(&[0, 0], 4, 3), insert_text(&[0, 0], 4, "dog")]
    );
    assert_eq!(result, doc("<p>the dog sat</p>"));
}

#[test]
fn marks_change_as_formatting_on_kept_characters() {
    let (edits, result) = rich("<p>hello world</p>", "<p>hello <b>world</b></p>");
    assert_eq!(
        edits,
        vec![Edit::Format {
            text: vec![0, 0],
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
            text: vec![0, 0],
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
    assert_eq!(diff_rich(&old, &tree("<p><b>x</b></p>")), Ok(vec![]));
    assert_eq!(
        diff_rich(&old, &tree("<p>x</p>")),
        Ok(vec![Edit::Format {
            text: vec![0, 0],
            at: 0,
            len: 1,
            marks: [("b--q1".to_owned(), None)].into(),
        }])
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
            insert_text(&[0, 0], 1, "b"),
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
    assert_eq!(edits, vec![insert_nodes(&[], 1, tree("<p>b</p>"))]);
    let (edits, _) = rich("<p>a</p><p>b</p><p>c</p>", "<p>a</p><p>c</p>");
    assert_eq!(edits, vec![remove_nodes(&[], 1, 1)]);
    // A move is one removal and one insertion; the blocks between stay.
    let (edits, result) = rich(
        "<p>a</p><p>b</p><p>c</p><p>d</p>",
        "<p>d</p><p>a</p><p>b</p><p>c</p>",
    );
    assert_eq!(
        edits,
        vec![
            remove_nodes(&[], 3, 1),
            insert_nodes(&[], 0, tree("<p>d</p>"))
        ]
    );
    assert_eq!(result, doc("<p>d</p><p>a</p><p>b</p><p>c</p>"));
    // A block of another name is replaced.
    let (edits, _) = rich("<p>t</p>", r#"<h level="1">t</h>"#);
    assert_eq!(
        edits,
        vec![
            remove_nodes(&[], 0, 1),
            insert_nodes(&[], 0, tree(r#"<h level="1">t</h>"#))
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
            insert_nodes(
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
            insert_text(&[0, 1, 0, 0], 3, "s"),
        ]
    );
    let (edits, _) = rich("<quote><p>a</p></quote>", "<quote><p>a</p><p>b</p></quote>");
    assert_eq!(edits, vec![insert_nodes(&[0], 1, tree("<p>b</p>"))]);
}

#[test]
fn unknown_content_is_matched_by_its_text_and_kept() {
    // FR-COLLAB-050: a writer that hands back what it read leaves it.
    let stored =
        r#"<p future="1">a<_-sup>2</_-sup><aside>bc</aside>d</p><figure><p>x</p></figure>"#;
    let old = tree(stored);
    assert_eq!(diff_rich(&old, &old), Ok(vec![]));
    assert_eq!(diff_rich(&old, &conform(&old)), Ok(vec![]));
    assert_eq!(diff_plain(&old, &plain_text(&old)), Ok(vec![]));
    // An edit of its text is made inside it.
    let (edits, result) = rich(stored, "<p>a2bXcd</p><p>x</p>");
    // The paragraph's runs "a" and "2" are one text; the aside is child 1.
    assert_eq!(edits, vec![insert_text(&[0, 1, 0], 1, "X")]);
    assert_eq!(
        result,
        doc(r#"<p future="1">a<_-sup>2</_-sup><aside>bXc</aside>d</p><figure><p>x</p></figure>"#)
    );
    let (edits, _) = plain(stored, "a2bYcd\nx");
    assert_eq!(edits, vec![insert_text(&[0, 1, 0], 1, "Y")]);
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
    assert_eq!(edits.first(), Some(&remove_nodes(&[], 1, count)));
    assert!(
        matches!(edits.get(1), Some(Edit::InsertNodes { index: 1, nodes, .. }) if nodes.len() == count)
    );
    // Under the cap, paired blocks are diffed in place.
    let (edits, _) = rich("<p>a</p><p>b</p>", "<p>a</p><p>c</p>");
    assert_eq!(
        edits,
        // The whole text goes, and the new one is made where it was.
        vec![
            remove_nodes(&[1], 0, 1),
            insert_nodes(&[1], 0, vec![Node::text("c")])
        ]
    );
}

#[test]
fn plain_text_edits_keep_marks_outside_the_change() {
    // FR-COLLAB-049: inserted characters take the marks before them.
    let (edits, result) = plain("<p>he<b>llo</b> world</p>", "hellooo world");
    assert_eq!(edits, vec![insert_marked(&[0, 0], 5, "oo", bold())]);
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
    assert!(apply(&mut nodes, &[remove_nodes(&[3], 0, 1)]).is_err());
    assert!(apply(&mut nodes, &[remove_nodes(&[0], 0, 2)]).is_err());
    assert!(apply(&mut nodes, &[delete_text(&[0, 0], 0, 5)]).is_err());
    assert!(apply(&mut nodes, &[insert_nodes(&[0], 9, vec![])]).is_err());
    assert!(apply(&mut nodes, &[insert_text(&[0], 0, "x")]).is_err());
    assert!(apply(&mut nodes, &[delete_text(&[0, 0, 0], 0, 1)]).is_err());
    assert_eq!(nodes, tree("<p>a</p>"));
}

#[test]
fn positions_count_utf8_bytes_of_runs_and_one_per_element() {
    // The core's Yrs documents count text in UTF-8 bytes (OffsetKind::Bytes):
    // an emoji, a surrogate pair in UTF-16, is 4; a combining acute accent
    // is 2; an element is 1.
    let (edits, _) = rich("<p>a😀b</p>", "<p>a😀Xb</p>");
    assert_eq!(edits, vec![insert_text(&[0, 0], 5, "X")]);
    let (edits, _) = rich("<p>a😀b</p>", "<p>ab</p>");
    assert_eq!(edits, vec![delete_text(&[0, 0], 1, 4)]);
    let (edits, result) = rich("<p>😀e\u{301}x</p>", "<p><b>😀e\u{301}</b>x</p>");
    assert_eq!(
        edits,
        vec![Edit::Format {
            text: vec![0, 0],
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
            delete_text(&[0, 0], 1, 2),
            insert_text(&[0, 0], 1, "\u{300}")
        ]
    );
    let (edits, _) = rich(
        r#"<p>😀<mention label="A" user="u"/>x</p>"#,
        r#"<p>😀<mention label="A" user="u"/>xy</p>"#,
    );
    // The text after the mention is child 2; "y" joins it at its end.
    assert_eq!(edits, vec![insert_text(&[0, 2], 1, "y")]);
}

#[test]
fn plain_diffs_count_utf8_bytes_too() {
    let (edits, _) = plain("<p>he<b>😀</b>y</p>", "he😀😀y");
    assert_eq!(edits, vec![insert_marked(&[0, 0], 6, "😀", bold())]);
    let (edits, result) = plain(r#"<p>😀<mention label="A" user="u"/>!</p>"#, "😀@B!");
    assert_eq!(
        edits,
        // The mention goes; "@B" joins the text that ends where it was.
        vec![remove_nodes(&[0], 1, 1), insert_text(&[0, 0], 4, "@B")]
    );
    assert_eq!(mentions(&result), Vec::<String>::new());
    let (edits, _) = plain("<p>x<aside>😀a</aside></p>", "x😀ba");
    assert_eq!(edits, vec![insert_text(&[0, 1, 0], 4, "b")]);
    let (_, result) = plain("<p>a😀</p><p>e\u{301}b</p>", "a😀e\u{301}b");
    assert_eq!(serialize(&result), doc("<p>a😀e\u{301}b</p>"));
}

#[test]
fn a_position_inside_a_character_is_refused() {
    let mut nodes = tree("<p>😀</p>");
    assert_eq!(
        apply(&mut nodes, &[insert_text(&[0, 0], 2, "x")]),
        Err(ApplyError::OutOfRange)
    );
    assert_eq!(
        apply(&mut nodes, &[delete_text(&[0, 0], 0, 3)]),
        Err(ApplyError::OutOfRange)
    );
    assert_eq!(apply(&mut nodes, &[delete_text(&[0, 0], 0, 4)]), Ok(()));
    assert_eq!(serialize(&nodes), doc("<p/>"));
}

#[test]
fn a_block_the_format_does_not_list_is_edited_inside() {
    // FR-COLLAB-050: unknown content is never deleted by a diff; an edit
    // wholly inside one that holds only runs is made inside it.
    let stored = r#"<p>a</p><aside future="1">hello</aside><p>b</p>"#;
    let (edits, result) = rich(stored, "<p>a</p><p>hello world</p><p>b</p>");
    assert_eq!(edits, vec![insert_text(&[1, 0], 5, " world")]);
    assert_eq!(
        result,
        doc(r#"<p>a</p><aside future="1">hello world</aside><p>b</p>"#)
    );
    let (edits, result) = plain(stored, "a\nhelp\nb");
    assert_eq!(
        edits,
        vec![delete_text(&[1, 0], 3, 2), insert_text(&[1, 0], 3, "p")]
    );
    assert_eq!(
        serialize(&result),
        doc(r#"<p>a</p><aside future="1">help</aside><p>b</p>"#)
    );
    // A line break keeps it with what comes before the break, and a new
    // paragraph after it takes what follows; emptying leaves it empty, with
    // the empty line as a paragraph after it. It is never removed.
    let (_, result) = plain(stored, "a\nhel\nlo\nb");
    assert_eq!(
        serialize(&result),
        doc(r#"<p>a</p><aside future="1">hel</aside><p>lo</p><p>b</p>"#)
    );
    let (_, result) = plain(stored, "a\n\nhello\nb");
    assert_eq!(
        serialize(&result),
        doc(r#"<p>a</p><aside future="1"/><p><br/>hello</p><p>b</p>"#)
    );
    let (_, result) = plain(stored, "a\n\nb");
    assert_eq!(
        serialize(&result),
        doc(r#"<p>a</p><aside future="1"/><p/><p>b</p>"#)
    );
    // The rich diff empties it when the paragraph in its place cannot be
    // written inside it, and puts the paragraph after it.
    let (_, result) = rich(stored, "<p>a</p><p/><p>b</p>");
    assert_eq!(result, doc(r#"<p>a</p><aside future="1"/><p/><p>b</p>"#));
    let (_, result) = rich(stored, "<p>a</p><p>hel<br/>lo</p><p>b</p>");
    assert_eq!(
        result,
        doc(r#"<p>a</p><aside future="1"/><p>hel<br/>lo</p><p>b</p>"#)
    );
    let (_, result) = rich(stored, r#"<p>a</p><h level="2">hello</h><p>b</p>"#);
    assert_eq!(
        result,
        doc(r#"<p>a</p><aside future="1"/><h level="2">hello</h><p>b</p>"#)
    );
}

#[test]
fn inserted_characters_join_the_text_at_their_edge() {
    // An insert at a text's edge joins that text; between elements, or
    // into an empty paragraph, it makes a new text.
    let (edits, _) = rich("<p><br/>x</p>", "<p>y<br/>x</p>");
    assert_eq!(edits, vec![insert_nodes(&[0], 0, vec![Node::text("y")])]);
    let (edits, _) = rich("<p>x<br/></p>", "<p>x<br/>y</p>");
    assert_eq!(edits, vec![insert_nodes(&[0], 2, vec![Node::text("y")])]);
    let (edits, _) = rich("<p>a<br/>b</p>", "<p>az<br/>b</p>");
    assert_eq!(edits, vec![insert_text(&[0, 0], 1, "z")]);
    let (edits, _) = rich("<p/>", "<p>new</p>");
    assert_eq!(edits, vec![insert_nodes(&[0], 0, vec![Node::text("new")])]);
    // An element inside a text splits it: what follows moves after it.
    let (edits, result) = rich("<p>abcd</p>", "<p>ab<br/>cd</p>");
    assert_eq!(
        edits,
        vec![
            delete_text(&[0, 0], 2, 2),
            insert_nodes(
                &[0],
                1,
                vec![
                    Node::element("br", planrs_richtext::Attrs::new(), vec![]),
                    Node::text("cd")
                ]
            ),
        ]
    );
    assert_eq!(result, doc("<p>ab<br/>cd</p>"));
}

#[test]
fn a_diff_never_removes_a_block_the_format_does_not_list() {
    // FR-COLLAB-050: in a range the diff removes, in a capped diff, and in
    // a block the plain diff rewrites, an unknown block is emptied and
    // kept.
    let (_, result) = plain("<figure><p>x</p></figure>", "xy");
    assert_eq!(serialize(&result), doc("<figure/><p>xy</p>"));
    let (_, result) = rich(
        "<p>a</p><figure><p>x</p></figure><aside>y</aside><p>b</p>",
        "<p>a</p><p>b</p>",
    );
    assert_eq!(result, doc("<p>a</p><figure/><aside/><p>b</p>"));
    let (_, result) = plain("<p>a</p><figure><p>x</p></figure><p>b</p>", "ab");
    assert_eq!(serialize(&result), doc("<p>ab</p><figure/>"));
    let count = MAX_EDITS;
    let old = (0..count)
        .map(|n| format!("<p>old {n}</p>"))
        .collect::<Vec<_>>()
        .concat();
    let new = (0..count)
        .map(|n| format!("<p>new {n}</p>"))
        .collect::<Vec<_>>()
        .concat();
    let (_, result) = rich(
        &format!("<p>first</p>{old}<aside>kept</aside>{old}<p>last</p>"),
        &format!("<p>first</p>{new}{new}<p>last</p>"),
    );
    assert!(
        result.contains("<aside/>"),
        "the unknown block stays, emptied"
    );
}

#[test]
fn a_container_name_inside_a_value_is_an_unknown_block_to_both_diffs() {
    // FR-COLLAB-050: `section`, `doc`, and the other containers' names out
    // of their place are unknown blocks to both diffs, as to the readers.
    let (_, result) = plain("<section><p>x</p></section>", "xy");
    assert_eq!(
        serialize(&result),
        doc(r#"<section kind="text"/><p>xy</p>"#)
    );
    let (_, result) = plain("<p>a</p><doc><p>x</p></doc><p>b</p>", "ab");
    assert_eq!(serialize(&result), doc("<p>ab</p><doc/>"));
    let (_, result) = rich(
        "<p>a</p><label><p>x</p></label><widget>y</widget><p>b</p>",
        "<p>a</p><p>b</p>",
    );
    assert_eq!(
        result,
        doc(r#"<p>a</p><label/><widget kind="checklist"/><p>b</p>"#)
    );
}
