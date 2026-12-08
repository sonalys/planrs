//! Entry labels stored in [`LABELS_ROOT`] (`text:labels`, DR-0068).

use yrs::{Any, ReadTxn, WriteTxn};

use crate::{CrdtError, LABELS_ROOT, rich_text_bridge};

/// The field of an entry that holds its label, and the name a reader of the
/// entry reads it by, wherever it is stored.
pub(crate) const LABEL_FIELD: &str = "label";

/// A label in [`LABELS_ROOT`] (DR-0068 (h)).
pub(crate) const LABEL_ELEMENT: &str = "label";

/// The attribute of a label naming its entry by id.
pub(crate) const LABEL_ID_ATTR: &str = "id";

/// The element of a label that holds its rich text: the unit a label
/// editor binds and the bridge reads and writes.
pub(crate) const LABEL_DOC_ELEMENT: &str = "doc";

/// The labels [`LABELS_ROOT`] holds, in order, each with the id of its
/// entry: a `label` element whose `id` is a non-empty string. Nothing when
/// the document has no labels root.
pub(crate) fn label_elements<T: ReadTxn>(txn: &T) -> Vec<(String, yrs::XmlElementRef)> {
    let Some(root) = txn.get_xml_fragment(LABELS_ROOT) else {
        return Vec::new();
    };
    rich_text_bridge::children_of(&root, txn)
        .into_iter()
        .filter_map(|node| label_named(txn, node))
        .collect()
}

/// A child of the labels root as a label: the id of the entry it names
/// and the element, when it is a `label` whose `id` is a non-empty string.
/// Any other child, a foreign client's value or type among them, is none.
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

/// The label of the entry `id`: the first label in [`LABELS_ROOT`] that
/// names it (FR-CHECK-086).
pub(crate) fn label_element<T: ReadTxn>(txn: &T, id: &str) -> Option<yrs::XmlElementRef> {
    let root = txn.get_xml_fragment(LABELS_ROOT)?;
    rich_text_bridge::children_of(&root, txn)
        .into_iter()
        .find_map(|node| {
            label_named(txn, node)
                .filter(|(named, _)| named == id)
                .map(|(_, label)| label)
        })
}

/// The `doc` of a label: its first child of that name, whatever lies
/// before it.
pub(crate) fn label_doc<T: ReadTxn>(
    txn: &T,
    label: &yrs::XmlElementRef,
) -> Option<yrs::XmlElementRef> {
    rich_text_bridge::children_of(AsRef::<yrs::XmlFragmentRef>::as_ref(label), txn)
        .into_iter()
        .find_map(|node| match node {
            yrs::Out::YXmlElement(doc) if doc.tag().as_ref() == LABEL_DOC_ELEMENT => Some(doc),
            _ => None,
        })
}

/// The plain text a label shows (FR-AUTO-040, FR-COLLAB-045): its `doc`
/// read tolerantly by the bridge, what the format cannot hold left out. A
/// label with no `doc`, or one too deep to read, shows no text; reading
/// never fails (NFR-RELIABILITY-030).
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

/// The `doc` of the entry `id`'s label, made when there is none: a label
/// naming the entry with an empty `doc`, appended to [`LABELS_ROOT`] (the
/// shape of the `labels-label` fixture), or a `doc` appended to a label
/// that has none.
pub(crate) fn ensure_label_doc(txn: &mut yrs::TransactionMut<'_>, id: &str) -> yrs::XmlElementRef {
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

/// Writes `text` as plain text over the label of the entry `id` (made
/// when it has none) in the caller's transaction, through the bridge's
/// `write_plain`: only the changed range is touched, and what lies
/// outside it keeps its marks and elements (FR-AUTO-040).
///
/// On an error or a panic the transaction may be part written: the caller
/// runs it guarded ([`CrdtDocument::transact_guarded`]), which leaves the
/// transaction behind and rebuilds the document, as `apply_update` does
/// (DR-0068, settled with package 4a).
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

/// Reads an entry's label handed as its XML text form ([`NewBlock::label`]):
/// a `<rich-text v="1">` document as
/// its tree, made what the format reads it as (`conform`), and anything
/// else as plain text. One past a label's size refuses the write before
/// anything is written.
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

/// Writes `label` over the label of the entry `id` (made when it has none)
/// in the caller's transaction: a tree through the bridge's `write_tree`,
/// which writes only what differs from the label as stored, and plain text
/// as [`write_label_plain`] writes it. An error leaves the transaction part
/// written, as [`write_label_plain`]'s does.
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

/// The XML text form of the entry `id`'s label (`<rich-text v="1">…`):
/// its `doc` read tolerantly, what the format cannot hold left out, as a
/// reader shows it. `None` when [`LABELS_ROOT`] holds no label naming it.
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

/// Removes from [`LABELS_ROOT`] every label naming one of `ids`, in the
/// caller's transaction (FR-CHECK-080). Nothing when the document has no
/// labels root.
pub(crate) fn remove_labels(
    txn: &mut yrs::TransactionMut<'_>,
    ids: &std::collections::HashSet<&str>,
) {
    use yrs::XmlFragment as _;
    let Some(root) = txn.get_xml_fragment(LABELS_ROOT) else {
        return;
    };
    // Every child is counted, an element or not, as the root's places are.
    let places: Vec<u32> = (0u32..)
        .zip(rich_text_bridge::children_of(&root, &*txn))
        .filter_map(|(place, node)| {
            let (id, _) = label_named(&*txn, node)?;
            ids.contains(id.as_str()).then_some(place)
        })
        .collect();
    // Each run of adjacent places at once, from the end, so earlier places
    // stay what they were.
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

/// The plain text of every entry's label in [`LABELS_ROOT`], by the
/// entry's id: the first label naming an entry is its label
/// (FR-CHECK-086). Empty when the document has no labels root.
pub(crate) fn root_labels<T: ReadTxn>(txn: &T) -> std::collections::HashMap<String, String> {
    let mut labels = std::collections::HashMap::new();
    for (id, label) in label_elements(txn) {
        if let std::collections::hash_map::Entry::Vacant(vacant) = labels.entry(id) {
            vacant.insert(label_plain_text(txn, &label));
        }
    }
    labels
}
