use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use planrs_richtext::{
    ApplyError, Edit, Embeds, MAX_VALUE_NESTING, Marks, Node, StoredError, apply, conform,
    diff_plain, diff_rich, from_stored_json_str, plain_text,
};
use serde_json::{Value, json};
use yrs::updates::decoder::Decode as _;
use yrs::{
    Any, Array as _, ArrayRef, Doc, Number, ReadTxn as _, Text as _, Transact, TransactionMut,
    Xml as _, XmlElementPrelim, XmlElementRef, XmlFragment as _, XmlFragmentRef, XmlOut,
    XmlTextPrelim,
};

use super::{Unit, WriteError, read, write_edits, write_plain, write_tree};
fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/rich-text/v1")
}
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
        Value::Object(entries) => Any::Map(Arc::new(
            entries
                .iter()
                .map(|(key, value)| (key.clone(), any_of(value)))
                .collect(),
        )),
    }
}
fn write_shape(txn: &mut TransactionMut<'_>, holder: &XmlFragmentRef, shape: &Value) {
    for (index, node) in shape.as_array().unwrap().iter().enumerate() {
        let index = u32::try_from(index).unwrap();
        if let Some(name) = node.get("element") {
            let element =
                holder.insert(txn, index, XmlElementPrelim::empty(name.as_str().unwrap()));
            for (key, value) in node
                .get("attrs")
                .and_then(Value::as_object)
                .into_iter()
                .flatten()
            {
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
                let end = text.len(txn);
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
fn holding(limits: &str, shape: &Value) -> (Doc, Unit) {
    let doc = Doc::new();
    let unit = unit_in(&doc, limits);
    write_shape(&mut doc.transact_mut(), &unit.holder, shape);
    (doc, unit)
}

fn read_as(doc: &Doc, unit: &Unit, embeds: Embeds) -> Result<Vec<Node>, StoredError> {
    read(&doc.transact(), unit, embeds)
}
fn tree(shape: &Value) -> Vec<Node> {
    from_stored_json_str(&shape.to_string(), Embeds::Refuse).unwrap()
}
fn merged(mut nodes: Vec<Node>) -> Vec<Node> {
    planrs_richtext::normalize(&mut nodes);
    nodes
}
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
fn on_small_stack(bytes: usize, test: impl FnOnce() + Send + 'static) {
    std::thread::Builder::new()
        .stack_size(bytes)
        .spawn(test)
        .unwrap()
        .join()
        .unwrap();
}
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
        let expected = from_stored_json_str(
            &fs::read_to_string(fixtures().join(format!("{name}.tree.json"))).unwrap(),
            Embeds::Refuse,
        )
        .unwrap();
        let (doc, unit) = holding(meta["limits"].as_str().unwrap(), &stored);
        assert_eq!(
            read_as(&doc, &unit, Embeds::Refuse),
            Ok(expected.clone()),
            "{name}"
        );
        assert_eq!(read_as(&doc, &unit, Embeds::Skip), Ok(expected), "{name}");
    }
}
#[test]
fn a_value_nested_past_127_levels_is_not_read() {
    let shape = |levels: usize| {
        let doc = Doc::new();
        let unit = unit_in(&doc, "body");
        {
            let mut txn = doc.transact_mut();
            let p = unit
                .holder
                .insert(&mut txn, 0, XmlElementPrelim::empty("p"));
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
    assert_eq!(
        read_as(&doc, &unit, Embeds::Refuse),
        Err(StoredError::TooDeep)
    );
    assert_eq!(
        read_as(&doc, &unit, Embeds::Skip),
        Ok(tree(
            &json!([{ "element": "p", "children": [{ "text": [{ "insert": "a" }] }] }])
        ))
    );
}
#[test]
fn an_embed_or_a_foreign_child_is_a_misfit() {
    let doc = Doc::new();
    let unit = unit_in(&doc, "label");
    {
        let mut txn = doc.transact_mut();
        let p = unit
            .holder
            .insert(&mut txn, 0, XmlElementPrelim::empty("p"));
        let text = p.insert(&mut txn, 0, XmlTextPrelim::new("ab"));
        text.insert_embed(&mut txn, 1, Any::Bool(true));
    }
    assert_eq!(
        read_as(&doc, &unit, Embeds::Refuse),
        Err(StoredError::Embed)
    );
    let plain = tree(&json!([{ "element": "p", "children": [{ "text": [{ "insert": "ab" }] }] }]));
    assert_eq!(read_as(&doc, &unit, Embeds::Skip), Ok(plain.clone()));
    let doc = Doc::new();
    let unit = unit_in(&doc, "root");
    {
        let mut txn = doc.transact_mut();
        let p = unit
            .holder
            .insert(&mut txn, 0, XmlElementPrelim::empty("p"));
        p.insert(&mut txn, 0, XmlTextPrelim::new("ab"));
        AsRef::<ArrayRef>::as_ref(&unit.holder).insert(&mut txn, 1, "loose");
    }
    assert_eq!(
        read_as(&doc, &unit, Embeds::Refuse),
        Err(StoredError::Malformed)
    );
    assert_eq!(read_as(&doc, &unit, Embeds::Skip), Ok(plain.clone()));
    let doc = Doc::new();
    let unit = unit_in(&doc, "body");
    {
        let mut txn = doc.transact_mut();
        let p = unit
            .holder
            .insert(&mut txn, 0, XmlElementPrelim::empty("p"));
        p.insert(&mut txn, 0, XmlTextPrelim::new("ab"));
        p.insert_attribute(&mut txn, "x-attr", yrs::TextPrelim::new("shared"));
    }
    assert_eq!(
        read_as(&doc, &unit, Embeds::Refuse),
        Err(StoredError::Malformed)
    );
    assert_eq!(read_as(&doc, &unit, Embeds::Skip), Ok(plain));
    let result = write_plain(&mut doc.transact_mut(), &unit, "abc");
    assert_eq!(result, Err(WriteError::Misfit(StoredError::Malformed)));
}
struct MixedAny;

impl yrs::block::Prelim for MixedAny {
    type Return = yrs::block::Unused;

    fn into_content(
        self,
        _txn: &mut TransactionMut<'_>,
    ) -> (yrs::block::ItemContent, Option<Self>) {
        (
            yrs::block::ItemContent::Any(vec![Any::String("xy".into()), Any::Bool(true)]),
            None,
        )
    }

    fn integrate(self, _txn: &mut TransactionMut<'_>, _inner_ref: yrs::branch::BranchPtr) {}
}
type AddContent = fn(&mut TransactionMut<'_>, &yrs::XmlTextRef);
#[test]
fn a_strict_read_refuses_a_text_holding_anything_but_strings() {
    let cases: [(&str, AddContent); 3] = [
        ("an embed of \"xy\" and one of \"\"", |txn, text| {
            text.insert_embed(txn, 1, Any::String("xy".into()));
            text.insert_embed(txn, 1, Any::String("".into()));
        }),
        ("a lone embed of a string", |txn, text| {
            text.insert_embed(txn, 1, Any::String("xy".into()));
        }),
        ("plain content of several values", |txn, text| {
            text.apply_delta(txn, [yrs::types::Delta::Inserted(MixedAny, None)]);
        }),
    ];
    for (case, add) in cases {
        let doc = Doc::new();
        let unit = unit_in(&doc, "body");
        {
            let mut txn = doc.transact_mut();
            let p = unit
                .holder
                .insert(&mut txn, 0, XmlElementPrelim::empty("p"));
            let text = p.insert(&mut txn, 0, XmlTextPrelim::new("ab"));
            add(&mut txn, &text);
        }
        assert_eq!(
            read_as(&doc, &unit, Embeds::Refuse),
            Err(StoredError::Embed),
            "{case}"
        );
        let result = write_plain(&mut doc.transact_mut(), &unit, "abc");
        assert_eq!(
            result,
            Err(WriteError::Misfit(StoredError::Embed)),
            "{case}"
        );
    }
}
#[test]
fn a_mark_whose_value_reads_as_null_is_no_mark() {
    let doc = Doc::new();
    let unit = unit_in(&doc, "body");
    {
        let mut txn = doc.transact_mut();
        let p = unit
            .holder
            .insert(&mut txn, 0, XmlElementPrelim::empty("p"));
        let text = p.insert(&mut txn, 0, XmlTextPrelim::new(""));
        let marks: yrs::types::Attrs = [
            ("x-mark".into(), Any::Undefined),
            (
                "b".into(),
                Any::Map(Arc::new(std::collections::HashMap::new())),
            ),
        ]
        .into();
        text.insert_with_attributes(&mut txn, 0, "ab", marks);
        let delta = text.diff(&txn, yrs::types::text::YChange::identity);
        assert_eq!(
            delta[0]
                .attributes
                .as_ref()
                .map(|marks| marks.get("x-mark")),
            Some(Some(&Any::Undefined)),
            "Yrs keeps the mark"
        );
    }
    let expected = tree(&json!([{
        "element": "p",
        "children": [{ "text": [{ "insert": "ab", "attributes": { "b": {} } }] }],
    }]));
    for embeds in [Embeds::Refuse, Embeds::Skip] {
        assert_eq!(read_as(&doc, &unit, embeds), Ok(expected.clone()));
    }
    let (result, update) = written(&doc, |txn| write_tree(txn, &unit, &expected));
    assert_eq!(result, Ok(()));
    assert!(
        update.is_empty(),
        "handing back what was read writes nothing"
    );
}
#[test]
fn numbers_read_as_javascript_holds_them() {
    let doc = Doc::new();
    let unit = unit_in(&doc, "body");
    {
        let mut txn = doc.transact_mut();
        let h = unit
            .holder
            .insert(&mut txn, 0, XmlElementPrelim::empty("h"));
        h.insert_attribute(&mut txn, "level", Any::Number(Number::Float(2.0)));
        h.insert_attribute(&mut txn, "x-half", Any::Number(Number::Float(1.5)));
        h.insert_attribute(&mut txn, "x-zero", Any::Number(Number::Float(-0.0)));
        h.insert_attribute(
            &mut txn,
            "x-past",
            Any::Number(Number::Int(9_007_199_254_740_993)),
        );
        h.insert_attribute(&mut txn, "x-nan", Any::Number(Number::Float(f64::NAN)));
        let nested = Any::Map(Arc::new(
            [("n".to_owned(), Any::Number(Number::Float(3.0)))].into(),
        ));
        h.insert_attribute(&mut txn, "x-nested", nested);
    }
    let read = read_as(&doc, &unit, Embeds::Refuse).unwrap();
    let Node::Element(h) = &read[0] else {
        panic!("an element");
    };
    assert_eq!(h.attrs["level"], json!(2));
    assert!(
        h.attrs["level"].is_i64(),
        "a whole double reads as an integer"
    );
    assert_eq!(h.attrs["x-half"], json!(1.5));
    assert_eq!(h.attrs["x-zero"], json!(0));
    assert_eq!(h.attrs["x-past"], json!(9_007_199_254_740_992_f64));
    assert_eq!(h.attrs["x-nan"], Value::Null);
    assert_eq!(h.attrs["x-nested"], json!({ "n": 3 }));
}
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
        assert_eq!(
            read_as(&doc, &unit, Embeds::Skip),
            Err(StoredError::TooDeep)
        );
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
        assert_eq!(
            read_as(&doc, &unit, Embeds::Refuse),
            Err(StoredError::TooDeep)
        );
        let read = read_as(&doc, &unit, Embeds::Skip).unwrap();
        assert_eq!(
            planrs_richtext::depth(&read),
            planrs_richtext::MAX_TYPE_DEPTH
        );
    });
}
fn recorded(doc: &Doc) -> Arc<Mutex<Vec<Vec<u8>>>> {
    let updates = Arc::new(Mutex::new(Vec::new()));
    let sink = updates.clone();
    doc.observe_update_v1("bridge-test", move |_, event| {
        sink.lock().unwrap().push(event.update.clone());
    })
    .unwrap();
    updates
}
fn written<R>(doc: &Doc, write: impl FnOnce(&mut TransactionMut<'_>) -> R) -> (R, Vec<u8>) {
    let before = doc.transact().state_vector();
    let result = write(&mut doc.transact_mut());
    let after = doc.transact().state_vector();
    let update = if after == before {
        Vec::new()
    } else {
        doc.transact().encode_state_as_update_v1(&before)
    };
    (result, update)
}

fn value_fixtures() -> Vec<(String, String, Vec<Node>)> {
    let mut found: Vec<(String, String, Vec<Node>)> = fs::read_dir(fixtures())
        .unwrap()
        .filter_map(|entry| {
            let name = entry.unwrap().file_name().into_string().unwrap();
            name.strip_suffix(".meta.json").map(str::to_owned)
        })
        .filter_map(|name| {
            let meta: Value = serde_json::from_str(
                &fs::read_to_string(fixtures().join(format!("{name}.meta.json"))).unwrap(),
            )
            .unwrap();
            if meta["scope"] != "value" {
                return None;
            }
            let text = fs::read_to_string(fixtures().join(format!("{name}.tree.json"))).unwrap();
            let tree = from_stored_json_str(&text, Embeds::Refuse).unwrap();
            Some((name, meta["limits"].as_str().unwrap().to_owned(), tree))
        })
        .collect();
    found.sort_by(|a, b| a.0.cmp(&b.0));
    found
}
#[test]
fn every_value_fixture_round_trips_through_a_written_tree() {
    let fixtures = value_fixtures();
    assert!(fixtures.len() > 50, "the fixtures are found");
    for pair in fixtures.windows(2) {
        let [(name, limits, tree), (next, _, next_tree)] = pair else {
            continue;
        };
        let doc = Doc::new();
        let unit = unit_in(&doc, limits);
        let (result, _) = written(&doc, |txn| write_tree(txn, &unit, tree));
        assert_eq!(result, Ok(()), "{name}");
        let stored = read_as(&doc, &unit, Embeds::Refuse).unwrap();
        assert_eq!(stored, conform(tree), "{name}");

        let (result, update) = written(&doc, |txn| write_tree(txn, &unit, &stored));
        assert_eq!(result, Ok(()), "{name}");
        assert!(
            update.is_empty(),
            "{name}: handing back what was read writes nothing"
        );

        let edits = diff_rich(&stored, next_tree).unwrap();
        let mut expected = stored;
        apply(&mut expected, &edits).unwrap();
        let (result, _) = written(&doc, |txn| write_tree(txn, &unit, next_tree));
        if result == Err(WriteError::TooDeep) {
            continue;
        }
        assert_eq!(result, Ok(()), "{name} → {next}");
        let read = read_as(&doc, &unit, Embeds::Refuse).unwrap();
        assert_eq!(merged(read), merged(expected), "{name} → {next}");
    }
}

fn paragraph(text: &str) -> Value {
    json!({ "element": "p", "children": [{ "text": [{ "insert": text }] }] })
}

fn bold() -> Value {
    json!({ "b": {} })
}
#[test]
fn edits_are_performed_as_on_the_tree() {
    let shape = json!([{
        "element": "p",
        "children": [{ "text": [
            { "insert": "bold", "attributes": bold() },
            { "insert": " plain" },
        ] }],
    }]);
    let (doc, unit) = holding("body", &shape);
    let edits = vec![
        Edit::InsertText {
            text: vec![0, 0],
            at: 4,
            insert: "!".into(),
            marks: Marks::new(),
        },
        Edit::InsertText {
            text: vec![0, 0],
            at: 0,
            insert: "»".into(),
            marks: [("i".to_owned(), json!({}))].into(),
        },
        Edit::Format {
            text: vec![0, 0],
            at: 11,
            len: 2,
            marks: [("u".to_owned(), Some(json!({})))].into(),
        },
        Edit::SetAttr {
            node: vec![0],
            name: "align".into(),
            value: json!("center"),
        },
        Edit::InsertNodes {
            parent: vec![],
            index: 1,
            nodes: tree(&json!([
                { "element": "ul", "children": [
                    { "element": "li", "children": [
                        { "element": "p", "attrs": { "x-n": 2.0 }, "children": [{ "text": [
                            { "insert": "one", "attributes": { "link": { "href": "h", "title": null } } },
                            { "insert": " two" },
                        ] }] },
                    ] },
                ] },
                { "element": "hr" },
            ])),
        },
        Edit::RemoveNodes {
            parent: vec![],
            index: 2,
            count: 1,
        },
    ];
    let base = read_as(&doc, &unit, Embeds::Refuse).unwrap();
    let mut expected = base.clone();
    apply(&mut expected, &edits).unwrap();
    let (result, _) = written(&doc, |txn| write_edits(txn, &unit, &base, &edits));
    assert_eq!(result, Ok(()));
    let read = read_as(&doc, &unit, Embeds::Refuse).unwrap();
    assert_eq!(merged(read.clone()), merged(expected));
    assert_eq!(
        read[0],
        tree(&json!([{
            "element": "p",
            "attrs": { "align": "center" },
            "children": [{ "text": [
                { "insert": "»", "attributes": { "i": {} } },
                { "insert": "bold", "attributes": bold() },
                { "insert": "! pla" },
                { "insert": "in", "attributes": { "u": {} } },
            ] }],
        }]))[0]
    );
}
#[test]
fn plain_text_over_rich_text_keeps_what_it_does_not_change() {
    let shape = json!([
        { "element": "p", "children": [
            { "text": [{ "insert": "Hello " }, { "insert": "world", "attributes": bold() }, { "insert": ", " }] },
            { "element": "mention", "attrs": { "user": "u1", "label": "Ann" } },
        ] },
        paragraph("second line"),
    ]);
    let (doc, unit) = holding("label", &shape);
    let stored = read_as(&doc, &unit, Embeds::Refuse).unwrap();
    assert_eq!(plain_text(&stored), "Hello world, @Ann\nsecond line");
    let new = "Hello brave world, @Ann\nsecond line";
    let mut expected = stored.clone();
    apply(&mut expected, &diff_plain(&stored, new).unwrap()).unwrap();
    let (result, _) = written(&doc, |txn| write_plain(txn, &unit, new));
    assert_eq!(result, Ok(()));
    let read = read_as(&doc, &unit, Embeds::Refuse).unwrap();
    assert_eq!(merged(read.clone()), merged(expected));
    assert_eq!(plain_text(&read), new);
    let Node::Element(first) = &read[0] else {
        panic!("a paragraph");
    };
    assert!(
        first
            .children
            .iter()
            .any(|node| node.name() == Some("mention"))
    );
    let Node::Text(text) = &first.children[0] else {
        panic!("a text");
    };
    assert!(
        text.runs
            .iter()
            .any(|run| run.text == "world" && run.marks.contains_key("b"))
    );
}
fn many_paragraphs(count: usize) -> (Doc, Unit, Vec<Node>) {
    let doc = Doc::new();
    let unit = unit_in(&doc, "body");
    let shape: Vec<Value> = (0..count)
        .map(|index| paragraph(&format!("Paragraph number {index} holds some text.")))
        .collect();
    let value = tree(&Value::Array(shape));
    let (result, _) = written(&doc, |txn| write_tree(txn, &unit, &value));
    assert_eq!(result, Ok(()));
    (doc, unit, value)
}
#[test]
fn an_update_is_proportional_to_the_change() {
    let (doc, unit, value) = many_paragraphs(400);
    let whole = doc
        .transact()
        .encode_state_as_update_v1(&yrs::StateVector::default())
        .len();
    assert!(whole > 15_000, "the value is large: {whole} bytes");

    let plain = plain_text(&value).replace("number 200 ", "number two hundred ");
    let (result, update) = written(&doc, |txn| write_plain(txn, &unit, &plain));
    assert_eq!(result, Ok(()));
    assert!(
        !update.is_empty() && update.len() < 120,
        "{} bytes",
        update.len()
    );

    let mut formatted = read_as(&doc, &unit, Embeds::Refuse).unwrap();
    let Node::Element(p) = &mut formatted[300] else {
        panic!("a paragraph");
    };
    let Node::Text(text) = &mut p.children[0] else {
        panic!("a text");
    };
    text.runs[0].marks.insert("b".into(), json!({}));
    let (result, update) = written(&doc, |txn| write_tree(txn, &unit, &formatted));
    assert_eq!(result, Ok(()));
    assert!(
        !update.is_empty() && update.len() < 120,
        "{} bytes",
        update.len()
    );
    assert_eq!(read_as(&doc, &unit, Embeds::Refuse), Ok(formatted));
}
#[test]
fn a_refused_write_leaves_nothing_pending() {
    let shape = json!([paragraph("one"), paragraph("two")]);
    let (doc, unit) = holding("label", &shape);
    let updates = recorded(&doc);
    let before = read_as(&doc, &unit, Embeds::Refuse).unwrap();
    let state = doc.transact().state_vector();
    let refused = |result: Result<(), WriteError>, why: WriteError| {
        assert_eq!(result, Err(why));
        assert!(updates.lock().unwrap().is_empty(), "{why:?}: no update");
        assert_eq!(doc.transact().state_vector(), state, "{why:?}");
        assert_eq!(read_as(&doc, &unit, Embeds::Refuse).as_ref(), Ok(&before));
    };
    let out_of_range = vec![
        Edit::InsertText {
            text: vec![0, 0],
            at: 3,
            insert: " more".into(),
            marks: Marks::new(),
        },
        Edit::DeleteText {
            text: vec![1, 0],
            at: 2,
            len: 10,
        },
    ];
    let result = write_edits(&mut doc.transact_mut(), &unit, &before, &out_of_range);
    refused(result, WriteError::Unfit(ApplyError::OutOfRange));
    let mut deep = json!({ "element": "p" });
    for _ in 0..(planrs_richtext::MAX_TYPE_DEPTH - 2) {
        deep = json!({ "element": "quote", "children": [deep] });
    }
    let too_deep = vec![
        Edit::RemoveNodes {
            parent: vec![],
            index: 0,
            count: 1,
        },
        Edit::InsertNodes {
            parent: vec![],
            index: 0,
            nodes: tree(&json!([deep])),
        },
    ];
    let result = write_edits(&mut doc.transact_mut(), &unit, &before, &too_deep);
    refused(result, WriteError::TooDeep);
    let fits = tree(&json!([deep["children"][0]]));
    assert_eq!(
        planrs_richtext::depth(&fits),
        planrs_richtext::MAX_TYPE_DEPTH - 2
    );
    let deep_value = vec![Edit::SetAttr {
        node: vec![0],
        name: "x-attr".into(),
        value: nested_json(crate::update_skim::MAX_VALUE_DEPTH + 1),
    }];
    let result = write_edits(&mut doc.transact_mut(), &unit, &before, &deep_value);
    refused(result, WriteError::TooDeep);
    let mut older = before.clone();
    older.pop();
    let remove_first = vec![Edit::RemoveNodes {
        parent: vec![],
        index: 0,
        count: 1,
    }];
    let result = write_edits(&mut doc.transact_mut(), &unit, &older, &remove_first);
    refused(result, WriteError::Stale);
    {
        let mut txn = doc.transact_mut();
        let Some(XmlOut::Element(p)) = unit.holder.get(&txn, 1) else {
            panic!("a paragraph");
        };
        let Some(XmlOut::Text(text)) = p.get(&txn, 0) else {
            panic!("a text");
        };
        text.insert_embed(&mut txn, 1, Any::Bool(true));
    }
    updates.lock().unwrap().clear();
    let state = doc.transact().state_vector();
    let result = write_plain(&mut doc.transact_mut(), &unit, "one\ntwo, edited");
    assert_eq!(result, Err(WriteError::Misfit(StoredError::Embed)));
    assert!(updates.lock().unwrap().is_empty());
    assert_eq!(doc.transact().state_vector(), state);
}
#[test]
fn concurrent_writes_merge() {
    let (first, unit, value) = many_paragraphs(3);
    let state = first
        .transact()
        .encode_state_as_update_v1(&yrs::StateVector::default());
    let second = Doc::new();
    second
        .transact_mut()
        .apply_update(yrs::Update::decode_v1(&state).unwrap())
        .unwrap();
    let Some(XmlOut::Element(section)) = second
        .get_or_insert_xml_fragment("text:body")
        .get(&second.transact(), 0)
    else {
        panic!("the section");
    };
    let other = Unit::element(&section);
    assert_eq!(read_as(&second, &other, Embeds::Refuse), Ok(value.clone()));

    let plain = plain_text(&value);
    let (result, from_first) = written(&first, |txn| {
        write_plain(txn, &unit, &plain.replace("number 0 ", "number zero "))
    });
    assert_eq!(result, Ok(()));
    let mut formatted = value;
    let Node::Element(p) = &mut formatted[2] else {
        panic!("a paragraph");
    };
    let Node::Text(text) = &mut p.children[0] else {
        panic!("a text");
    };
    text.runs[0].marks.insert("i".into(), json!({}));
    let (result, from_second) = written(&second, |txn| {
        let mut ok = write_tree(txn, &other, &formatted);
        if ok.is_ok() {
            ok = write_plain(
                txn,
                &other,
                &plain_text(&formatted).replace("number 1 ", "number one "),
            );
        }
        ok
    });
    assert_eq!(result, Ok(()));

    first
        .transact_mut()
        .apply_update(yrs::Update::decode_v1(&from_second).unwrap())
        .unwrap();
    second
        .transact_mut()
        .apply_update(yrs::Update::decode_v1(&from_first).unwrap())
        .unwrap();
    let merged = read_as(&first, &unit, Embeds::Refuse).unwrap();
    assert_eq!(read_as(&second, &other, Embeds::Refuse), Ok(merged.clone()));
    assert_eq!(
        plain_text(&merged),
        "Paragraph number zero holds some text.\n\
         Paragraph number one holds some text.\n\
         Paragraph number 2 holds some text."
    );
    let Node::Element(p) = &merged[2] else {
        panic!("a paragraph");
    };
    let Node::Text(text) = &p.children[0] else {
        panic!("a text");
    };
    assert!(text.runs.iter().all(|run| run.marks.contains_key("i")));
}
#[test]
fn a_value_an_update_cannot_carry_is_kept_but_never_reinserted() {
    let doc = Doc::new();
    let unit = unit_in(&doc, "label");
    {
        let mut txn = doc.transact_mut();
        let first = unit
            .holder
            .insert(&mut txn, 0, XmlElementPrelim::empty("p"));
        first.insert(&mut txn, 0, XmlTextPrelim::new("first line"));
        let second = unit
            .holder
            .insert(&mut txn, 1, XmlElementPrelim::empty("p"));
        second.insert(&mut txn, 0, XmlTextPrelim::new("second "));
        let mention = second.insert(&mut txn, 1, XmlElementPrelim::empty("mention"));
        mention.insert_attribute(&mut txn, "user", "u1");
        mention.insert_attribute(&mut txn, "label", "Ann");
        mention.insert_attribute(
            &mut txn,
            "x-attr",
            nested_any(crate::update_skim::MAX_VALUE_DEPTH + 8),
        );
        second.insert(&mut txn, 2, XmlTextPrelim::new(" end"));
    }
    let stored = read_as(&doc, &unit, Embeds::Refuse).unwrap();
    assert_eq!(plain_text(&stored), "first line\nsecond @Ann end");
    let deep = nested_json(crate::update_skim::MAX_VALUE_DEPTH + 8);
    let (result, update) = written(&doc, |txn| write_tree(txn, &unit, &stored));
    assert_eq!(result, Ok(()));
    assert!(update.is_empty());
    let (result, update) = written(&doc, |txn| {
        write_plain(txn, &unit, "first line, edited\nsecond @Ann end")
    });
    assert_eq!(result, Ok(()));
    assert!(!update.is_empty());
    let read = read_as(&doc, &unit, Embeds::Refuse).unwrap();
    let Node::Element(second) = &read[1] else {
        panic!("a paragraph");
    };
    let Node::Element(mention) = &second.children[1] else {
        panic!("the mention");
    };
    assert_eq!(mention.attrs["x-attr"], deep);
    let updates = recorded(&doc);
    let state = doc.transact().state_vector();
    let result = write_plain(
        &mut doc.transact_mut(),
        &unit,
        "first line, editedsecond @Ann end",
    );
    assert_eq!(result, Err(WriteError::TooDeep));
    assert!(updates.lock().unwrap().is_empty());
    assert_eq!(doc.transact().state_vector(), state);
    assert_eq!(read_as(&doc, &unit, Embeds::Refuse), Ok(read));
}
#[test]
fn a_unit_of_unknown_depth_takes_no_insert() {
    use yrs::Map as _;
    let doc = Doc::new();
    let map = doc.get_or_insert_map("map:foreign");
    let unit = {
        let mut txn = doc.transact_mut();
        let fragment: XmlFragmentRef = map.insert(
            &mut txn,
            "nested",
            yrs::XmlFragmentPrelim::new::<_, ()>([yrs::types::xml::XmlIn::from(
                XmlElementPrelim::empty("doc"),
            )]),
        );
        let Some(XmlOut::Element(element)) = fragment.get(&txn, 0) else {
            panic!("the element");
        };
        let p = element.insert(&mut txn, 0, XmlElementPrelim::empty("p"));
        p.insert(&mut txn, 0, XmlTextPrelim::new("ab"));
        Unit::element(&element)
    };
    assert_eq!(unit.depth, planrs_richtext::MAX_TYPE_DEPTH);
    assert_eq!(unit.allowed_depth(), 0);

    let (result, update) = written(&doc, |txn| write_plain(txn, &unit, "abc"));
    assert_eq!(result, Ok(()));
    assert!(!update.is_empty());
    let state = doc.transact().state_vector();
    let result = write_plain(&mut doc.transact_mut(), &unit, "abc\nd");
    assert_eq!(result, Err(WriteError::TooDeep));
    assert_eq!(doc.transact().state_vector(), state);
}
