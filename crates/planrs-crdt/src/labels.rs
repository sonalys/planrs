use yrs::{Any, ReadTxn, WriteTxn};

use crate::{CrdtError, LABELS_ROOT, rich_text_bridge};
pub(crate) const LABEL_FIELD: &str = "label";
pub(crate) const LABEL_ELEMENT: &str = "label";
pub(crate) const LABEL_ID_ATTR: &str = "id";
pub(crate) const LABEL_DOC_ELEMENT: &str = "doc";
pub(crate) fn label_elements<T: ReadTxn>(txn: &T) -> Vec<(String, yrs::XmlElementRef)> {
    let Some(root) = txn.get_xml_fragment(LABELS_ROOT) else {
        return Vec::new();
    };
    rich_text_bridge::children_of(&root, txn)
        .into_iter()
        .filter_map(|node| label_named(txn, node))
        .collect()
}
fn label_named<T: ReadTxn>(txn: &T, node: yrs::Out) -> Option<(String, yrs::XmlElementRef)> {
    use yrs::Xml as _;
    let yrs::Out::YXmlElement(label) = node else {
        return None;
    };
    if label.tag().as_ref() != LABEL_ELEMENT {
        return None;
    }
    match label.get_attribute(txn, LABEL_ID_ATTR) {
        Some(yrs::Out::Any(Any::String(id))) if !id.is_empty() => Some((id.to_string(), label)),
        _ => None,
    }
}
pub fn label_element<T: ReadTxn>(txn: &T, id: &str) -> Option<yrs::XmlElementRef> {
    let root = txn.get_xml_fragment(LABELS_ROOT)?;
    rich_text_bridge::children_of(&root, txn)
        .into_iter()
        .find_map(|node| {
            label_named(txn, node)
                .filter(|(named, _)| named == id)
                .map(|(_, label)| label)
        })
}
pub fn label_doc<T: ReadTxn>(txn: &T, label: &yrs::XmlElementRef) -> Option<yrs::XmlElementRef> {
    rich_text_bridge::children_of(AsRef::<yrs::XmlFragmentRef>::as_ref(label), txn)
        .into_iter()
        .find_map(|node| match node {
            yrs::Out::YXmlElement(doc) if doc.tag().as_ref() == LABEL_DOC_ELEMENT => Some(doc),
            _ => None,
        })
}
pub(crate) fn label_plain_text<T: ReadTxn>(txn: &T, label: &yrs::XmlElementRef) -> String {
    label_doc(txn, label)
        .and_then(|doc| {
            rich_text_bridge::read(
                txn,
                &rich_text_bridge::Unit::element(&doc),
                planrs_richtext::Embeds::Skip,
            )
            .ok()
        })
        .map_or_else(String::new, |nodes| planrs_richtext::plain_text(&nodes))
}
pub fn ensure_label_doc(txn: &mut yrs::TransactionMut<'_>, id: &str) -> yrs::XmlElementRef {
    use yrs::{Xml as _, XmlElementPrelim, XmlFragment as _};
    if let Some(label) = label_element(&*txn, id) {
        if let Some(doc) = label_doc(&*txn, &label) {
            return doc;
        }
        let at = label.len(&*txn);
        return label.insert(txn, at, XmlElementPrelim::empty(LABEL_DOC_ELEMENT));
    }
    let root = txn.get_or_insert_xml_fragment(LABELS_ROOT);
    let at = root.len(&*txn);
    let label = root.insert(txn, at, XmlElementPrelim::empty(LABEL_ELEMENT));
    label.insert_attribute(txn, LABEL_ID_ATTR, id);
    label.insert(txn, 0, XmlElementPrelim::empty(LABEL_DOC_ELEMENT))
}
pub(crate) fn write_label_plain(
    txn: &mut yrs::TransactionMut<'_>,
    id: &str,
    text: &str,
) -> Result<(), rich_text_bridge::WriteError> {
    let doc = ensure_label_doc(txn, id);
    let written = rich_text_bridge::write_plain(txn, &rich_text_bridge::Unit::element(&doc), text);
    #[cfg(test)]
    assert!(
        !crate::tests::PANIC_WHILE_WRITING_LABEL.with(std::cell::Cell::get),
        "a panic inside Yrs, for the test"
    );
    written
}
pub(crate) fn parsed_label(text: &str) -> Result<planrs_richtext::Parsed, CrdtError> {
    match planrs_richtext::parse(text, planrs_richtext::Limits::LABEL) {
        Ok(planrs_richtext::Parsed::RichText(tree)) => Ok(planrs_richtext::Parsed::RichText(
            planrs_richtext::conform(&tree),
        )),
        Ok(literal) => Ok(literal),
        Err(planrs_richtext::TooLarge) => Err(CrdtError::InvalidSnapshot(
            "an entry's label is larger than a label may be".into(),
        )),
    }
}
pub(crate) fn write_label(
    txn: &mut yrs::TransactionMut<'_>,
    id: &str,
    label: &planrs_richtext::Parsed,
) -> Result<(), rich_text_bridge::WriteError> {
    match label {
        planrs_richtext::Parsed::Literal(text) => write_label_plain(txn, id, text),
        planrs_richtext::Parsed::RichText(tree) => {
            let doc = ensure_label_doc(txn, id);
            rich_text_bridge::write_tree(txn, &rich_text_bridge::Unit::element(&doc), tree)
        }
    }
}
pub fn write_label_content(
    txn: &mut yrs::TransactionMut<'_>,
    id: &str,
    rich_text: Option<&str>,
    plain: Option<&str>,
) -> Result<(), CrdtError> {
    let err = || CrdtError::InvalidSnapshot("an entry's label could not be written".into());
    if let Some(raw) = rich_text {
        let parsed = parsed_label(raw)?;
        return write_label(txn, id, &parsed).map_err(|_| err());
    }
    if let Some(text) = plain {
        return write_label_plain(txn, id, text).map_err(|_| err());
    }
    let _ = ensure_label_doc(txn, id);
    Ok(())
}
pub(crate) fn label_xml<T: ReadTxn>(txn: &T, id: &str) -> Option<String> {
    let label = label_element(txn, id)?;
    let tree = label_doc(txn, &label)
        .and_then(|doc| {
            rich_text_bridge::read(
                txn,
                &rich_text_bridge::Unit::element(&doc),
                planrs_richtext::Embeds::Skip,
            )
            .ok()
        })
        .unwrap_or_default();
    Some(planrs_richtext::serialize(&tree))
}
pub(crate) fn remove_labels(
    txn: &mut yrs::TransactionMut<'_>,
    ids: &std::collections::HashSet<&str>,
) {
    use yrs::XmlFragment as _;
    let Some(root) = txn.get_xml_fragment(LABELS_ROOT) else {
        return;
    };
    let places: Vec<u32> = (0u32..)
        .zip(rich_text_bridge::children_of(&root, &*txn))
        .filter_map(|(place, node)| {
            let (id, _) = label_named(&*txn, node)?;
            ids.contains(id.as_str()).then_some(place)
        })
        .collect();
    let mut end = places.len();
    while end > 0 {
        let mut start = end - 1;
        while start > 0 && places[start - 1] + 1 == places[start] {
            start -= 1;
        }
        root.remove_range(txn, places[start], places[end - 1] - places[start] + 1);
        end = start;
    }
}
pub(crate) fn root_labels<T: ReadTxn>(txn: &T) -> std::collections::HashMap<String, String> {
    let mut labels = std::collections::HashMap::new();
    for (id, label) in label_elements(txn) {
        if let std::collections::hash_map::Entry::Vacant(vacant) = labels.entry(id) {
            vacant.insert(label_plain_text(txn, &label));
        }
    }
    labels
}
