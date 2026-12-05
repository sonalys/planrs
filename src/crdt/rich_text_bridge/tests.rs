//! The bridge's tests (DR-0068 package 4a): what a Yrs document holding a
//! value in the stored shape reads as, and what a write leaves in it.

use std::fs;
use std::path::PathBuf;

use planrs_richtext::{Embeds, MAX_VALUE_NESTING, Node, StoredError, from_stored_json_str};
use serde_json::{Value, json};
use yrs::{
    Any, Array as _, ArrayRef, Doc, Number, Text as _, Transact, TransactionMut, Xml as _,
    XmlElementPrelim, XmlElementRef, XmlFragment as _, XmlFragmentRef, XmlTextPrelim,
};

use super::{Unit, read};

/// The frozen fixtures of the format, version 1.
fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/rich-text/v1")
}

/// A JSON value as Yrs holds it, written as the JSON spells it: an
/// integer as an integer, any other number as a double, so a fixture's
/// `2.0` is stored as the double it is.
fn any_of(value: &Value) -> Any {
    match value {
        Value::Null => Any::Null,
        Value::Bool(value) => Any::Bool(*value),
        Value::Number(number) => match number.as_i64() {
            Some(integer) => Any::Number(Number::Int(integer)),
            None => Any::Number(Number::Float(number.as_f64().unwrap())),
        },
        Value::String(text) => Any::String(text.as_str().into()),
        Value::Array(items) => Any::Array(items.iter().map(any_of).collect::<Vec<_>>().into()),
        Value::Object(entries) => Any::Map(std::sync::Arc::new(
            entries
                .iter()
                .map(|(key, value)| (key.clone(), any_of(value)))
                .collect(),
        )),
    }
}

/// Writes a value's stored shape (a fixture's `.stored.json`) into a
/// holder, as a binding would store it: each element with its attributes,
/// each text with its runs and their formatting attributes, and an insert
/// that is not a string as an embed.
fn write_shape(txn: &mut TransactionMut<'_>, holder: &XmlFragmentRef, shape: &Value) {
    for (index, node) in shape.as_array().unwrap().iter().enumerate() {
        let index = u32::try_from(index).unwrap();
        if let Some(name) = node.get("element") {
            let element = holder.insert(txn, index, XmlElementPrelim::empty(name.as_str().unwrap()));
            for (key, value) in node.get("attrs").and_then(Value::as_object).into_iter().flatten() {
                element.insert_attribute(txn, key.as_str(), any_of(value));
            }
            if let Some(children) = node.get("children") {
                let inner = AsRef::<XmlFragmentRef>::as_ref(&element).clone();
                write_shape(txn, &inner, children);
            }
        } else {
            let text = holder.insert(txn, index, XmlTextPrelim::new(""));
            for run in node["text"].as_array().unwrap() {
                let attributes: yrs::types::Attrs = run
                    .get("attributes")
                    .and_then(Value::as_object)
                    .into_iter()
                    .flatten()
                    .map(|(key, value)| (key.as_str().into(), any_of(value)))
                    .collect();
                let end = yrs::Text::len(&text, txn);
                match &run["insert"] {
                    Value::String(insert) => {
                        text.insert_with_attributes(txn, end, insert, attributes);
                    }
                    embed => {
                        text.insert_embed_with_attributes(txn, end, any_of(embed), attributes);
                    }
                }
            }
        }
    }
}

/// A document holding an empty unit where `limits` (a fixture's metadata)
/// says the value lies: the `text:body` root itself (`root`), a body's
/// `section` (`body`), or a label's `doc` in `text:labels` (`label`).
fn unit_in(doc: &Doc, limits: &str) -> Unit {
    let body = doc.get_or_insert_xml_fragment("text:body");
    let labels = doc.get_or_insert_xml_fragment("text:labels");
    let mut txn = doc.transact_mut();
    match limits {
        "root" => Unit::root(body),
        "body" => {
            let section = body.insert(&mut txn, 0, XmlElementPrelim::empty("section"));
            section.insert_attribute(&mut txn, "id", "s1");
            section.insert_attribute(&mut txn, "kind", "text");
            Unit::element(&section)
        }
        "label" => {
            let label = labels.insert(&mut txn, 0, XmlElementPrelim::empty("label"));
            label.insert_attribute(&mut txn, "id", "e1");
            Unit::element(&label.insert(&mut txn, 0, XmlElementPrelim::empty("doc")))
        }
        other => panic!("no limits are named {other:?}"),
    }
}

/// A document whose unit holds the stored shape `shape`.
fn holding(limits: &str, shape: &Value) -> (Doc, Unit) {
    let doc = Doc::new();
    let unit = unit_in(&doc, limits);
    write_shape(&mut doc.transact_mut(), &unit.holder, shape);
    (doc, unit)
}

fn read_as(doc: &Doc, unit: &Unit, embeds: Embeds) -> Result<Vec<Node>, StoredError> {
    read(&doc.transact(), unit, embeds)
}

/// A tree read from its stored JSON by the crate.
fn tree(shape: &Value) -> Vec<Node> {
    from_stored_json_str(&shape.to_string(), Embeds::Refuse).unwrap()
}

/// `levels` arrays, nested.
fn nested_any(levels: usize) -> Any {
    let mut value = Any::Null;
    for _ in 0..levels {
        value = Any::Array(vec![value].into());
    }
    value
}

fn nested_json(levels: usize) -> Value {
    let mut value = Value::Null;
    for _ in 0..levels {
        value = Value::Array(vec![value]);
    }
    value
}

/// Runs `test` on a thread with a stack of `bytes`.
fn on_small_stack(bytes: usize, test: impl FnOnce() + Send + 'static) {
    std::thread::Builder::new()
        .stack_size(bytes)
        .spawn(test)
        .unwrap()
        .join()
        .unwrap();
}

// DR-0068 (b), package 4a: every fixture's stored shape, written into a
// Yrs document where its metadata says the value lies, reads back as its
// tree, strictly and tolerantly.
#[test]
fn every_fixture_stored_in_yrs_reads_as_its_tree() {
    let mut names: Vec<String> = fs::read_dir(fixtures())
        .unwrap()
        .filter_map(|entry| {
            let name = entry.unwrap().file_name().into_string().unwrap();
            name.strip_suffix(".stored.json").map(str::to_owned)
        })
        .collect();
    names.sort();
    assert!(names.len() > 100, "the fixtures are found");
    // The deepest fixtures nest past serde_json's default limit of 127
    // levels; they are trusted, and read as written (`2.0` stays a double).
    let json = |file: String| -> Value {
        let text = fs::read_to_string(fixtures().join(file)).unwrap();
        let mut reader = serde_json::Deserializer::from_str(&text);
        reader.disable_recursion_limit();
        let value = serde::Deserialize::deserialize(&mut reader).unwrap();
        reader.end().unwrap();
        value
    };
    for name in names {
        let meta = json(format!("{name}.meta.json"));
        let stored = json(format!("{name}.stored.json"));
        let expected =
            from_stored_json_str(&fs::read_to_string(fixtures().join(format!("{name}.tree.json"))).unwrap(), Embeds::Refuse)
                .unwrap();
        let (doc, unit) = holding(meta["limits"].as_str().unwrap(), &stored);
        assert_eq!(read_as(&doc, &unit, Embeds::Refuse), Ok(expected.clone()), "{name}");
        assert_eq!(read_as(&doc, &unit, Embeds::Skip), Ok(expected), "{name}");
    }
}

// DR-0068 (b): a mark's or an attribute's value nested 127 arrays deep is
// read; one nested 128 deep is not: left out by a tolerant read, refusing
// the tree in a strict one.
#[test]
fn a_value_nested_past_127_levels_is_not_read() {
    let shape = |levels: usize| {
        let doc = Doc::new();
        let unit = unit_in(&doc, "body");
        {
            let mut txn = doc.transact_mut();
            let p = unit.holder.insert(&mut txn, 0, XmlElementPrelim::empty("p"));
            p.insert_attribute(&mut txn, "x-attr", nested_any(levels));
            let text = p.insert(&mut txn, 0, XmlTextPrelim::new(""));
            let marks: yrs::types::Attrs = [("x-mark".into(), nested_any(levels))].into();
            text.insert_with_attributes(&mut txn, 0, "a", marks);
        }
        (doc, unit)
    };
    let (doc, unit) = shape(MAX_VALUE_NESTING);
    let deepest = nested_json(MAX_VALUE_NESTING);
    let read_whole = tree(&json!([{
        "element": "p",
        "attrs": { "x-attr": deepest },
        "children": [{ "text": [{ "insert": "a", "attributes": { "x-mark": deepest } }] }],
    }]));
    assert_eq!(read_as(&doc, &unit, Embeds::Refuse), Ok(read_whole.clone()));
    assert_eq!(read_as(&doc, &unit, Embeds::Skip), Ok(read_whole));

    let (doc, unit) = shape(MAX_VALUE_NESTING + 1);
    assert_eq!(read_as(&doc, &unit, Embeds::Refuse), Err(StoredError::TooDeep));
    assert_eq!(
        read_as(&doc, &unit, Embeds::Skip),
        Ok(tree(&json!([{ "element": "p", "children": [{ "text": [{ "insert": "a" }] }] }])))
    );
}

// DR-0068 (b), "Notes for the bridge": an embed is one position of its
// text, so a text holding one is a misfit: a strict read refuses it, a
// tolerant one leaves the embed out. So is a child that is neither an
// element nor a text.
#[test]
fn an_embed_or_a_foreign_child_is_a_misfit() {
    let doc = Doc::new();
    let unit = unit_in(&doc, "label");
    {
        let mut txn = doc.transact_mut();
        let p = unit.holder.insert(&mut txn, 0, XmlElementPrelim::empty("p"));
        let text = p.insert(&mut txn, 0, XmlTextPrelim::new("ab"));
        text.insert_embed(&mut txn, 1, Any::Bool(true));
    }
    assert_eq!(read_as(&doc, &unit, Embeds::Refuse), Err(StoredError::Embed));
    let plain = tree(&json!([{ "element": "p", "children": [{ "text": [{ "insert": "ab" }] }] }]));
    assert_eq!(read_as(&doc, &unit, Embeds::Skip), Ok(plain.clone()));

    // A plain value among the unit's children: no element, no text.
    let doc = Doc::new();
    let unit = unit_in(&doc, "root");
    {
        let mut txn = doc.transact_mut();
        let p = unit.holder.insert(&mut txn, 0, XmlElementPrelim::empty("p"));
        p.insert(&mut txn, 0, XmlTextPrelim::new("ab"));
        AsRef::<ArrayRef>::as_ref(&unit.holder).insert(&mut txn, 1, "loose");
    }
    assert_eq!(read_as(&doc, &unit, Embeds::Refuse), Err(StoredError::Malformed));
    assert_eq!(read_as(&doc, &unit, Embeds::Skip), Ok(plain));
}

// DR-0068 (b): Yrs's numbers are doubles; a whole one of magnitude at most
// 2^53 − 1 reads as that integer, any other as JavaScript holds it.
#[test]
fn numbers_read_as_javascript_holds_them() {
    let doc = Doc::new();
    let unit = unit_in(&doc, "body");
    {
        let mut txn = doc.transact_mut();
        let h = unit.holder.insert(&mut txn, 0, XmlElementPrelim::empty("h"));
        h.insert_attribute(&mut txn, "level", Any::Number(Number::Float(2.0)));
        h.insert_attribute(&mut txn, "x-half", Any::Number(Number::Float(1.5)));
        h.insert_attribute(&mut txn, "x-zero", Any::Number(Number::Float(-0.0)));
        h.insert_attribute(&mut txn, "x-past", Any::Number(Number::Int(9_007_199_254_740_993)));
        h.insert_attribute(&mut txn, "x-nan", Any::Number(Number::Float(f64::NAN)));
        let nested = Any::Map(std::sync::Arc::new(
            [("n".to_owned(), Any::Number(Number::Float(3.0)))].into(),
        ));
        h.insert_attribute(&mut txn, "x-nested", nested);
    }
    let read = read_as(&doc, &unit, Embeds::Refuse).unwrap();
    let Node::Element(h) = &read[0] else {
        panic!("an element");
    };
    assert_eq!(h.attrs["level"], json!(2));
    assert!(h.attrs["level"].is_i64(), "a whole double reads as an integer");
    assert_eq!(h.attrs["x-half"], json!(1.5));
    assert_eq!(h.attrs["x-zero"], json!(0));
    assert_eq!(h.attrs["x-past"], json!(9_007_199_254_740_992_f64));
    assert_eq!(h.attrs["x-nan"], Value::Null);
    assert_eq!(h.attrs["x-nested"], json!({ "n": 3 }));
}

// DR-0068 (b): no walk recurses. A tree nested 10,000 elements deep is
// refused as too deep, and a value nested 1,000 arrays deep is not read,
// on a thread whose stack a recursive walk would overflow; a tree exactly
// as deep as a value may nest reads.
#[test]
fn a_hostile_tree_is_read_without_recursion() {
    on_small_stack(256 * 1024, || {
        let doc = Doc::new();
        let root = doc.get_or_insert_xml_fragment("text:body");
        let mut deepest: Option<XmlElementRef> = None;
        {
            let mut txn = doc.transact_mut();
            for _ in 0..10_000 {
                let next = match &deepest {
                    Some(element) => element.insert(&mut txn, 0, XmlElementPrelim::empty("quote")),
                    None => root.insert(&mut txn, 0, XmlElementPrelim::empty("quote")),
                };
                deepest = Some(next);
            }
        }
        let unit = Unit::root(root);
        assert_eq!(read_as(&doc, &unit, Embeds::Skip), Err(StoredError::TooDeep));
        let inner = Unit::element(&deepest.unwrap());
        assert_eq!(inner.depth, 10_000);
        assert_eq!(inner.allowed_depth(), 0);
    });

    on_small_stack(256 * 1024, || {
        let doc = Doc::new();
        let root = doc.get_or_insert_xml_fragment("text:body");
        {
            let mut txn = doc.transact_mut();
            let mut element = root.insert(&mut txn, 0, XmlElementPrelim::empty("quote"));
            for _ in 1..planrs_richtext::MAX_TYPE_DEPTH {
                element = element.insert(&mut txn, 0, XmlElementPrelim::empty("quote"));
            }
            element.insert_attribute(&mut txn, "x-attr", nested_any(1_000));
        }
        let unit = Unit::root(root);
        assert_eq!(read_as(&doc, &unit, Embeds::Refuse), Err(StoredError::TooDeep));
        let read = read_as(&doc, &unit, Embeds::Skip).unwrap();
        assert_eq!(planrs_richtext::depth(&read), planrs_richtext::MAX_TYPE_DEPTH);
    });
}
