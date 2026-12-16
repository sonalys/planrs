use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::{Map as JsonMap, Value};
use yrs::branch::{Branch, BranchID};
use yrs::types::text::YChange;
use yrs::types::{Change, Event, PathSegment};
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{
    Any, Assoc, DeepObservable, Doc, GetString, IndexedSequence, Map, Number, OffsetKind, Options,
    Origin, Out, ReadTxn, StateVector, StickyIndex, Text, Transact, TransactionMut, UndoManager,
    Update, Xml, XmlElementPrelim, XmlElementRef, XmlFragment, XmlFragmentRef, XmlOut,
    XmlTextPrelim, XmlTextRef,
};

pub const EDITOR_LOCAL_ORIGIN: &[u8] = b"planrs-wasm-editor-local";
pub const COLLAB_SEED_ORIGIN: &[u8] = b"planrs-collaboration-seed";
const COLLAB_META_ROOT: &str = "map:collab";
static NEXT_OBSERVER_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PmNode {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attrs: Option<JsonMap<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<Vec<Self>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub marks: Option<Vec<PmMark>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PmMark {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attrs: Option<JsonMap<String, Value>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum LocalEditorOp {
    EditText {
        path: Vec<u32>,
        offset: u32,
        delete: u32,
        insert: String,
        #[serde(default)]
        marks: JsonMap<String, Value>,
        #[serde(default)]
        clear_marks: Vec<String>,
    },
    FormatText {
        path: Vec<u32>,
        offset: u32,
        len: u32,
        mark: String,
        #[serde(default)]
        attrs: Option<Value>,
    },
    SetAttr {
        path: Vec<u32>,
        key: String,
        #[serde(default)]
        value: Option<Value>,
    },
    SplitBlock {
        parent_path: Vec<u32>,
        child_idx: u32,
        xml_child_idx: u32,
        offset: u32,
        new_tag: String,
        #[serde(default)]
        new_attrs: JsonMap<String, Value>,
    },
    JoinBlocks {
        parent_path: Vec<u32>,
        first_child_idx: u32,
    },
    ReplaceChildren {
        parent_path: Vec<u32>,
        start_idx: u32,
        delete_count: u32,
        nodes: Vec<PmNode>,
    },
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RemotePatch {
    None,
    Subtrees { patches: Vec<SubtreePatch> },
    RootSplices { splices: Vec<RootSplice> },
    Full { doc: PmNode },
}

#[derive(Clone, Debug, Serialize)]
pub struct SubtreePatch {
    pub path: Vec<u32>,
    pub node: PmNode,
}

#[derive(Clone, Debug, Serialize)]
pub struct RootSplice {
    pub index: u32,
    pub delete: u32,
    pub nodes: Vec<PmNode>,
}

#[derive(Clone, Debug, Serialize)]
pub struct DecodedRelativePosition {
    pub path: Vec<u32>,
    pub offset: u32,
}

pub struct UndoOutput {
    pub changed: bool,
    pub update: Vec<u8>,
    pub patch_json: String,
}

#[derive(Default)]
struct RootSpliceRecord {
    index: u32,
    delete: u32,
    insert_len: u32,
}

#[derive(Default)]
struct DirtyState {
    full_refresh: bool,
    root_splices: Vec<RootSpliceRecord>,
    dirty_paths: BTreeSet<Vec<u32>>,
}

impl DirtyState {
    fn clear(&mut self) {
        self.full_refresh = false;
        self.root_splices.clear();
        self.dirty_paths.clear();
    }

    fn is_empty(&self) -> bool {
        !self.full_refresh && self.root_splices.is_empty() && self.dirty_paths.is_empty()
    }
}

#[derive(Clone, Debug)]
struct LabelBinding {
    id: String,
    doc_branch_id: BranchID,
}

pub struct EditorBridgeCore {
    doc: Doc,
    fragment: XmlFragmentRef,
    doc_is_utf16: bool,
    observer_key: String,
    local_origin: Vec<u8>,
    label_binding: Option<LabelBinding>,
    undo_manager: UndoManager,
    dirty: Arc<Mutex<DirtyState>>,
    capture_local_update: Arc<AtomicBool>,
    suppress_dirty: Arc<AtomicBool>,
    captured_updates: Arc<Mutex<Vec<Vec<u8>>>>,
}

impl Drop for EditorBridgeCore {
    fn drop(&mut self) {
        let _ = self.doc.unobserve_update_v1(self.observer_key.as_str());
        let _ = self.fragment.unobserve_deep(self.observer_key.as_str());
    }
}

fn lock_dirty(dirty: &Arc<Mutex<DirtyState>>) -> std::sync::MutexGuard<'_, DirtyState> {
    dirty
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn lock_updates(updates: &Arc<Mutex<Vec<Vec<u8>>>>) -> std::sync::MutexGuard<'_, Vec<Vec<u8>>> {
    updates
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn any_to_json(value: &Any) -> Value {
    match value {
        Any::Null | Any::Undefined => Value::Null,
        Any::Bool(flag) => Value::Bool(*flag),
        Any::Number(Number::Int(num)) => Value::from(*num),
        Any::Number(Number::Float(num)) => {
            serde_json::Number::from_f64(*num).map_or(Value::Null, Value::Number)
        }
        Any::String(text) => Value::String(text.to_string()),
        Any::Buffer(bytes) => Value::Array(bytes.iter().map(|b| Value::from(*b)).collect()),
        Any::Array(items) => Value::Array(items.iter().map(any_to_json).collect()),
        Any::Map(entries) => {
            let mut map = JsonMap::with_capacity(entries.len());
            for (k, v) in entries.iter() {
                map.insert(k.clone(), any_to_json(v));
            }
            Value::Object(map)
        }
    }
}

fn parse_json_unbounded<T: serde::de::DeserializeOwned>(input: &str) -> Result<T, String> {
    let mut de = serde_json::Deserializer::from_str(input);
    de.disable_recursion_limit();
    T::deserialize(&mut de).map_err(|e| e.to_string())
}

fn json_to_any(value: &Value) -> Any {
    match value {
        Value::Null => Any::Null,
        Value::Bool(flag) => Any::Bool(*flag),
        Value::Number(num) => {
            if let Some(i) = num.as_i64() {
                Any::Number(Number::Int(i))
            } else {
                Any::Number(Number::Float(num.as_f64().unwrap_or(0.0)))
            }
        }
        Value::String(text) => Any::String(text.as_str().into()),
        Value::Array(items) => Any::Array(items.iter().map(json_to_any).collect::<Vec<_>>().into()),
        Value::Object(entries) => {
            let mut map = HashMap::with_capacity(entries.len());
            for (k, v) in entries {
                map.insert(k.clone(), json_to_any(v));
            }
            Any::Map(Arc::new(map))
        }
    }
}

fn strip_overlapping_mark_name(name: &str) -> &str {
    name.split_once("--").map_or(name, |(base, _)| base)
}

fn utf16_to_doc_offset(doc_is_utf16: bool, text: &str, utf16_offset: u32) -> u32 {
    if doc_is_utf16 || text.is_ascii() {
        return utf16_offset.min(u32::try_from(text.len()).unwrap_or(u32::MAX));
    }
    let mut seen_utf16 = 0_u32;
    for (byte_idx, ch) in text.char_indices() {
        if seen_utf16 >= utf16_offset {
            return u32::try_from(byte_idx).unwrap_or(u32::MAX);
        }
        seen_utf16 = seen_utf16.saturating_add(u32::try_from(ch.len_utf16()).unwrap_or(1));
    }
    u32::try_from(text.len()).unwrap_or(u32::MAX)
}

fn utf16_range_to_doc(
    doc_is_utf16: bool,
    text: &str,
    start_utf16: u32,
    len_utf16: u32,
) -> (u32, u32) {
    if doc_is_utf16 || text.is_ascii() {
        let max_len = u32::try_from(text.len()).unwrap_or(u32::MAX);
        let start = start_utf16.min(max_len);
        let len = len_utf16.min(max_len.saturating_sub(start));
        return (start, len);
    }
    let start = utf16_to_doc_offset(false, text, start_utf16);
    let end = utf16_to_doc_offset(false, text, start_utf16.saturating_add(len_utf16));
    (start, end.saturating_sub(start))
}

fn doc_to_utf16_offset(doc_is_utf16: bool, text: &str, doc_offset: u32) -> u32 {
    if doc_is_utf16 || text.is_ascii() {
        return doc_offset;
    }
    let byte_target = usize::try_from(doc_offset)
        .unwrap_or(usize::MAX)
        .min(text.len());
    let mut utf16 = 0_u32;
    for (byte_idx, ch) in text.char_indices() {
        if byte_idx >= byte_target {
            break;
        }
        utf16 = utf16.saturating_add(u32::try_from(ch.len_utf16()).unwrap_or(1));
    }
    utf16
}

fn text_len_in_doc(doc_is_utf16: bool, s: &str) -> u32 {
    if doc_is_utf16 {
        u32::try_from(s.encode_utf16().count()).unwrap_or(u32::MAX)
    } else {
        u32::try_from(s.len()).unwrap_or(u32::MAX)
    }
}

fn attrs_from_marks(marks: &JsonMap<String, Value>, clear_marks: &[String]) -> yrs::types::Attrs {
    let mut out = yrs::types::Attrs::new();
    for key in clear_marks {
        if !marks.contains_key(key) {
            out.insert(Arc::<str>::from(key.as_str()), Any::Null);
        }
    }
    for (key, value) in marks {
        let any_val = match value {
            Value::Null => Any::Null,
            Value::Object(_) => json_to_any(value),
            _ => Any::Map(Arc::new(HashMap::new())),
        };
        out.insert(Arc::<str>::from(key.as_str()), any_val);
    }
    out
}

fn attrs_from_pm_marks(marks: Option<&[PmMark]>) -> yrs::types::Attrs {
    let mut out = yrs::types::Attrs::new();
    let Some(marks) = marks else {
        return out;
    };
    for mark in marks {
        let map = mark.attrs.as_ref().map_or_else(HashMap::new, |entries| {
            entries
                .iter()
                .map(|(k, v)| (k.clone(), json_to_any(v)))
                .collect()
        });
        out.insert(
            Arc::<str>::from(mark.kind.as_str()),
            Any::Map(Arc::new(map)),
        );
    }
    out
}

fn read_text_runs<T: ReadTxn>(txn: &T, text: &XmlTextRef, out: &mut Vec<PmNode>) {
    for chunk in text.diff(txn, YChange::identity) {
        let Out::Any(Any::String(s)) = chunk.insert else {
            out.push(PmNode {
                kind: "__planrs_embed__".to_owned(),
                attrs: None,
                content: None,
                text: None,
                marks: None,
            });
            continue;
        };
        if s.is_empty() {
            continue;
        }
        let mut marks = Vec::new();
        if let Some(attributes) = chunk.attributes {
            for (k, v) in attributes.iter() {
                if matches!(v, Any::Null | Any::Undefined) || k.as_ref() == "ychange" {
                    continue;
                }
                let kind = strip_overlapping_mark_name(k.as_ref()).to_owned();
                let attrs = match v {
                    Any::Map(entries) if !entries.is_empty() => {
                        let mut map = JsonMap::with_capacity(entries.len());
                        for (ak, av) in entries.iter() {
                            if !matches!(av, Any::Undefined) {
                                map.insert(ak.clone(), any_to_json(av));
                            }
                        }
                        if map.is_empty() { None } else { Some(map) }
                    }
                    _ => None,
                };
                marks.push(PmMark { kind, attrs });
            }
        }
        marks.sort_by(|a, b| a.kind.cmp(&b.kind));
        out.push(PmNode {
            kind: "text".to_owned(),
            attrs: None,
            content: None,
            text: Some(s.to_string()),
            marks: if marks.is_empty() { None } else { Some(marks) },
        });
    }
}

fn read_element<T: ReadTxn>(txn: &T, element: &XmlElementRef) -> PmNode {
    let mut attrs = JsonMap::new();
    for (name, value) in element.attributes(txn) {
        if name == "ychange" {
            continue;
        }
        match value {
            Out::Any(Any::Undefined) => {}
            Out::Any(any) => {
                attrs.insert(name.to_owned(), any_to_json(&any));
            }
            _ => {
                attrs.insert(name.to_owned(), Value::Null);
            }
        }
    }
    let holder = AsRef::<XmlFragmentRef>::as_ref(element);
    let mut content = Vec::new();
    for child in holder.children(txn) {
        match child {
            XmlOut::Element(el) => content.push(read_element(txn, &el)),
            XmlOut::Text(text) => read_text_runs(txn, &text, &mut content),
            XmlOut::Fragment(_) => content.push(PmNode {
                kind: "__planrs_unknown__".to_owned(),
                attrs: None,
                content: None,
                text: None,
                marks: None,
            }),
        }
    }
    PmNode {
        kind: element.tag().to_string(),
        attrs: if attrs.is_empty() { None } else { Some(attrs) },
        content: if content.is_empty() {
            None
        } else {
            Some(content)
        },
        text: None,
        marks: None,
    }
}

fn read_fragment_doc<T: ReadTxn>(txn: &T, fragment: &XmlFragmentRef) -> PmNode {
    let mut content = Vec::new();
    for child in fragment.children(txn) {
        match child {
            XmlOut::Element(el) => content.push(read_element(txn, &el)),
            _ => content.push(PmNode {
                kind: "__planrs_unknown__".to_owned(),
                attrs: None,
                content: None,
                text: None,
                marks: None,
            }),
        }
    }
    PmNode {
        kind: "doc".to_owned(),
        attrs: None,
        content: if content.is_empty() {
            None
        } else {
            Some(content)
        },
        text: None,
        marks: None,
    }
}

fn write_text_runs_to_xml(
    txn: &mut TransactionMut<'_>,
    xml_text: &XmlTextRef,
    base_offset: u32,
    doc_is_utf16: bool,
    runs: &[&PmNode],
) {
    let mut total_text = String::new();
    for node in runs {
        if let Some(s) = &node.text {
            total_text.push_str(s);
        }
    }
    if total_text.is_empty() {
        return;
    }
    if runs.len() == 1 {
        let attrs = attrs_from_pm_marks(runs[0].marks.as_deref());
        if attrs.is_empty() {
            xml_text.insert(txn, base_offset, &total_text);
        } else {
            xml_text.insert_with_attributes(txn, base_offset, &total_text, attrs);
        }
        return;
    }
    xml_text.insert(txn, base_offset, &total_text);
    let mut cursor = base_offset;
    for node in runs {
        let Some(s) = &node.text else {
            continue;
        };
        let len = text_len_in_doc(doc_is_utf16, s);
        if len == 0 {
            continue;
        }
        let attrs = attrs_from_pm_marks(node.marks.as_deref());
        if !attrs.is_empty() {
            xml_text.format(txn, cursor, len, attrs);
        }
        cursor = cursor.saturating_add(len);
    }
}

fn insert_pm_nodes(
    txn: &mut TransactionMut<'_>,
    holder: &XmlFragmentRef,
    start_idx: u32,
    doc_is_utf16: bool,
    nodes: &[PmNode],
) {
    let mut insert_at = start_idx;
    let mut i = 0;
    while i < nodes.len() {
        if nodes[i].kind == "text" {
            let mut group: Vec<&PmNode> = Vec::new();
            while i < nodes.len() && nodes[i].kind == "text" {
                group.push(&nodes[i]);
                i += 1;
            }
            let xml_text = holder.insert(txn, insert_at, XmlTextPrelim::new(""));
            write_text_runs_to_xml(txn, &xml_text, 0, doc_is_utf16, &group);
            insert_at = insert_at.saturating_add(1);
        } else {
            let node = &nodes[i];
            let element =
                holder.insert(txn, insert_at, XmlElementPrelim::empty(node.kind.as_str()));
            if let Some(attrs) = &node.attrs {
                for (k, v) in attrs {
                    if !v.is_null() && k != "ychange" {
                        element.insert_attribute(txn, k.as_str(), json_to_any(v));
                    }
                }
            }
            if let Some(children) = &node.content {
                let inner = AsRef::<XmlFragmentRef>::as_ref(&element).clone();
                insert_pm_nodes(txn, &inner, 0, doc_is_utf16, children);
            }
            insert_at = insert_at.saturating_add(1);
            i += 1;
        }
    }
}

fn holder_at<T: ReadTxn>(
    txn: &T,
    root: &XmlFragmentRef,
    path: &[u32],
) -> Result<XmlFragmentRef, String> {
    let mut holder = root.clone();
    for &idx in path {
        match holder.get(txn, idx) {
            Some(XmlOut::Element(el)) => {
                holder = AsRef::<XmlFragmentRef>::as_ref(&el).clone();
            }
            _ => return Err(format!("invalid holder path segment {idx}")),
        }
    }
    Ok(holder)
}

fn element_at<T: ReadTxn>(
    txn: &T,
    root: &XmlFragmentRef,
    path: &[u32],
) -> Result<XmlElementRef, String> {
    let (&last, parent) = path
        .split_last()
        .ok_or_else(|| "element path cannot be empty".to_owned())?;
    let holder = holder_at(txn, root, parent)?;
    match holder.get(txn, last) {
        Some(XmlOut::Element(el)) => Ok(el),
        _ => Err(format!("expected xml element at index {last}")),
    }
}

fn text_at<T: ReadTxn>(txn: &T, root: &XmlFragmentRef, path: &[u32]) -> Result<XmlTextRef, String> {
    let (&last, parent) = path
        .split_last()
        .ok_or_else(|| "text path cannot be empty".to_owned())?;
    let holder = holder_at(txn, root, parent)?;
    match holder.get(txn, last) {
        Some(XmlOut::Text(text)) => Ok(text),
        _ => Err(format!("expected xml text at index {last}")),
    }
}

fn append_xml_text_tail(
    txn: &mut TransactionMut<'_>,
    dest: &XmlTextRef,
    src_runs: &[(String, Option<yrs::types::Attrs>)],
    doc_is_utf16: bool,
) {
    let base = dest.len(txn);
    let mut concat = String::new();
    for (s, _) in src_runs {
        concat.push_str(s);
    }
    if concat.is_empty() {
        return;
    }
    if src_runs.len() == 1 {
        if let Some(attrs) = &src_runs[0].1
            && !attrs.is_empty()
        {
            dest.insert_with_attributes(txn, base, &concat, attrs.clone());
            return;
        }
        dest.insert(txn, base, &concat);
        return;
    }
    dest.insert(txn, base, &concat);
    let mut cursor = base;
    for (s, attrs) in src_runs {
        let len = text_len_in_doc(doc_is_utf16, s);
        if len == 0 {
            continue;
        }
        if let Some(attrs) = attrs
            && !attrs.is_empty()
        {
            dest.format(txn, cursor, len, attrs.clone());
        }
        cursor = cursor.saturating_add(len);
    }
}

fn extract_formatted_tail<T: ReadTxn>(
    txn: &T,
    text: &XmlTextRef,
    doc_is_utf16: bool,
    split_utf16: u32,
) -> (u32, Vec<(String, Option<yrs::types::Attrs>)>) {
    let full_str = text.get_string(txn);
    let split_doc = utf16_to_doc_offset(doc_is_utf16, &full_str, split_utf16);
    let total_doc = text.len(txn);
    let delete_len = total_doc.saturating_sub(split_doc);
    if delete_len == 0 {
        return (split_doc, Vec::new());
    }
    let mut runs = Vec::new();
    let mut seen_utf16 = 0_u32;
    for chunk in text.diff(txn, YChange::identity) {
        let Out::Any(Any::String(s)) = chunk.insert else {
            continue;
        };
        let chunk_utf16 = u32::try_from(s.encode_utf16().count()).unwrap_or(u32::MAX);
        let chunk_end = seen_utf16.saturating_add(chunk_utf16);
        if chunk_end > split_utf16 {
            let take_from_utf16 = split_utf16.saturating_sub(seen_utf16);
            let byte_start =
                usize::try_from(utf16_to_doc_offset(false, &s, take_from_utf16)).unwrap_or(s.len());
            let slice = &s[byte_start..];
            if !slice.is_empty() {
                let attrs = chunk.attributes.map(|boxed| *boxed);
                runs.push((slice.to_owned(), attrs));
            }
        }
        seen_utf16 = chunk_end;
    }
    (split_doc, runs)
}

fn extract_all_runs<T: ReadTxn>(
    txn: &T,
    text: &XmlTextRef,
) -> Vec<(String, Option<yrs::types::Attrs>)> {
    let mut runs = Vec::new();
    for chunk in text.diff(txn, YChange::identity) {
        let Out::Any(Any::String(s)) = chunk.insert else {
            continue;
        };
        if s.is_empty() {
            continue;
        }
        let attrs = chunk.attributes.map(|boxed| *boxed);
        runs.push((s.to_string(), attrs));
    }
    runs
}

fn copy_xml_out(
    txn: &mut TransactionMut<'_>,
    dest_holder: &XmlFragmentRef,
    insert_at: u32,
    item: &XmlOut,
    doc_is_utf16: bool,
) {
    match item {
        XmlOut::Element(el) => {
            let node = read_element(txn, el);
            insert_pm_nodes(txn, dest_holder, insert_at, doc_is_utf16, &[node]);
        }
        XmlOut::Text(src_text) => {
            let runs = extract_all_runs(txn, src_text);
            let dest_text = dest_holder.insert(txn, insert_at, XmlTextPrelim::new(""));
            append_xml_text_tail(txn, &dest_text, &runs, doc_is_utf16);
        }
        XmlOut::Fragment(_) => {}
    }
}

fn xml_out_branch(node: &XmlOut) -> *const Branch {
    match node {
        XmlOut::Element(el) => &raw const *AsRef::<Branch>::as_ref(el),
        XmlOut::Fragment(frag) => &raw const *AsRef::<Branch>::as_ref(frag),
        XmlOut::Text(txt) => &raw const *AsRef::<Branch>::as_ref(txt),
    }
}

fn xml_out_parent(node: &XmlOut) -> Option<XmlOut> {
    match node {
        XmlOut::Element(el) => el.parent(),
        XmlOut::Fragment(frag) => frag.parent(),
        XmlOut::Text(txt) => txt.parent(),
    }
}

fn find_branch_path_upward<T: ReadTxn>(
    txn: &T,
    root: &XmlFragmentRef,
    branch: yrs::branch::BranchPtr,
) -> Option<Vec<u32>> {
    let root_ptr: *const Branch = &raw const *AsRef::<Branch>::as_ref(root);
    let target_ptr: *const Branch = &raw const *branch;
    if std::ptr::eq(root_ptr, target_ptr) {
        return Some(Vec::new());
    }
    let mut chain: Vec<*const Branch> = Vec::with_capacity(6);
    let mut cur = XmlOut::try_from(branch).ok()?;
    loop {
        let ptr = xml_out_branch(&cur);
        if std::ptr::eq(ptr, root_ptr) {
            break;
        }
        chain.push(ptr);
        cur = xml_out_parent(&cur)?;
    }
    chain.reverse();
    let mut holder = root.clone();
    let mut path = Vec::with_capacity(chain.len());
    for expected in chain {
        let mut found: Option<(u32, XmlOut)> = None;
        for (idx, child) in holder.children(txn).enumerate() {
            if std::ptr::eq(xml_out_branch(&child), expected) {
                found = Some((u32::try_from(idx).unwrap_or(u32::MAX), child));
                break;
            }
        }
        let (idx, child) = found?;
        path.push(idx);
        if let XmlOut::Element(el) = child {
            holder = AsRef::<XmlFragmentRef>::as_ref(&el).clone();
        }
    }
    Some(path)
}

fn prune_subsumed_paths(paths: &BTreeSet<Vec<u32>>) -> Vec<Vec<u32>> {
    let mut kept: Vec<Vec<u32>> = Vec::with_capacity(paths.len());
    for path in paths {
        let subsumed = kept
            .iter()
            .any(|ancestor| ancestor.len() <= path.len() && path.starts_with(ancestor));
        if !subsumed {
            kept.push(path.clone());
        }
    }
    kept
}

impl EditorBridgeCore {
    pub fn new(root_name: &str) -> Self {
        let doc = Doc::with_options(Options {
            offset_kind: OffsetKind::Bytes,
            ..Options::default()
        });
        Self::from_doc(doc, root_name)
    }

    pub fn from_state(state: &[u8], root_name: &str) -> Result<Self, String> {
        let doc = Doc::with_options(Options {
            offset_kind: OffsetKind::Bytes,
            ..Options::default()
        });
        if !state.is_empty() {
            let update = Update::decode_v1(state).map_err(|e| e.to_string())?;
            doc.transact_mut()
                .apply_update(update)
                .map_err(|e| e.to_string())?;
        }
        Ok(Self::from_doc(doc, root_name))
    }

    pub fn from_doc(doc: Doc, root_name: &str) -> Self {
        Self::from_doc_with_options(doc, root_name, false)
    }

    pub fn from_doc_with_options(doc: Doc, root_name: &str, include_page_blocks: bool) -> Self {
        let fragment = doc.get_or_insert_xml_fragment(root_name.to_owned());
        Self::from_fragment(
            doc,
            fragment,
            EDITOR_LOCAL_ORIGIN.to_vec(),
            None,
            include_page_blocks,
        )
    }

    pub fn for_label(doc: Doc, label_id: &str) -> Result<Self, String> {
        let doc_branch_id = {
            let txn = doc.transact();
            let label = planrs_crdt::label_element(&txn, label_id)
                .ok_or_else(|| format!("missing label '{label_id}'"))?;
            let doc_el = planrs_crdt::label_doc(&txn, &label)
                .ok_or_else(|| format!("missing label doc '{label_id}'"))?;
            AsRef::<Branch>::as_ref(&doc_el).id()
        };
        let labels_root = doc.get_or_insert_xml_fragment(planrs_crdt::LABELS_ROOT);
        let origin = format!("planrs-wasm-label:{label_id}").into_bytes();
        Ok(Self::from_fragment(
            doc,
            labels_root,
            origin,
            Some(LabelBinding {
                id: label_id.to_owned(),
                doc_branch_id,
            }),
            false,
        ))
    }

    fn from_fragment(
        doc: Doc,
        fragment: XmlFragmentRef,
        local_origin: Vec<u8>,
        label_binding: Option<LabelBinding>,
        include_page_blocks: bool,
    ) -> Self {
        let doc_is_utf16 = doc.offset_kind() == OffsetKind::Utf16;
        let observer_key = format!(
            "planrs_editor_bridge_{}",
            NEXT_OBSERVER_ID.fetch_add(1, Ordering::Relaxed)
        );
        let dirty = Arc::new(Mutex::new(DirtyState::default()));
        let suppress_dirty = Arc::new(AtomicBool::new(false));
        let dirty_cb = Arc::clone(&dirty);
        let suppress_cb = Arc::clone(&suppress_dirty);
        if let Some(binding) = &label_binding {
            let target_id = binding.id.clone();
            let target_root = fragment.clone();
            fragment.observe_deep(observer_key.as_str(), move |txn, events| {
                if suppress_cb.load(Ordering::Relaxed) {
                    return;
                }
                let mut state = lock_dirty(&dirty_cb);
                if state.full_refresh {
                    return;
                }
                for event in events.iter() {
                    let path = event.path();
                    if path.len() <= 1 {
                        state.full_refresh = true;
                        return;
                    }
                    if let Some(&PathSegment::Index(idx)) = path.front()
                        && let Some(XmlOut::Element(el)) = target_root.get(txn, idx)
                        && el.tag().as_ref() == "label"
                        && let Some(Out::Any(Any::String(id))) = el.get_attribute(txn, "id")
                        && id.as_ref() == target_id.as_str()
                    {
                        state.full_refresh = true;
                        return;
                    }
                }
            });
        } else {
            fragment.observe_deep(observer_key.as_str(), move |txn, events| {
                if suppress_cb.load(Ordering::Relaxed) {
                    return;
                }
                let mut state = lock_dirty(&dirty_cb);
                if state.full_refresh {
                    return;
                }
                for event in events.iter() {
                    let raw_path = event.path();
                    let mut indices: Vec<u32> = Vec::with_capacity(raw_path.len());
                    let mut valid = true;
                    for seg in raw_path {
                        match seg {
                            PathSegment::Index(i) => indices.push(i),
                            PathSegment::Key(_) => {
                                valid = false;
                                break;
                            }
                        }
                    }
                    if !valid {
                        state.full_refresh = true;
                        return;
                    }
                    if matches!(event, Event::Text(_)) {
                        let _ = indices.pop();
                    }
                    if indices.is_empty() {
                        if let Event::XmlFragment(xml_ev) = event {
                            if !state.root_splices.is_empty() {
                                state.full_refresh = true;
                                return;
                            }
                            let mut cursor = 0_u32;
                            let mut current: Option<RootSpliceRecord> = None;
                            for change in xml_ev.delta(txn) {
                                match change {
                                    Change::Retain(n) => {
                                        if let Some(rec) = current.take() {
                                            state.root_splices.push(rec);
                                        }
                                        cursor = cursor.saturating_add(*n);
                                    }
                                    Change::Removed(n) => {
                                        let rec = current.get_or_insert(RootSpliceRecord {
                                            index: cursor,
                                            delete: 0,
                                            insert_len: 0,
                                        });
                                        rec.delete = rec.delete.saturating_add(*n);
                                    }
                                    Change::Added(items) => {
                                        let added = u32::try_from(items.len()).unwrap_or(u32::MAX);
                                        let rec = current.get_or_insert(RootSpliceRecord {
                                            index: cursor,
                                            delete: 0,
                                            insert_len: 0,
                                        });
                                        rec.insert_len = rec.insert_len.saturating_add(added);
                                        cursor = cursor.saturating_add(added);
                                    }
                                }
                            }
                            if let Some(rec) = current.take() {
                                state.root_splices.push(rec);
                            }
                        } else {
                            state.full_refresh = true;
                            return;
                        }
                    } else {
                        if indices.len() > 2 {
                            indices.truncate(2);
                        }
                        state.dirty_paths.insert(indices);
                    }
                }
            });
        }

        let capture_local_update = Arc::new(AtomicBool::new(false));
        let captured_updates = Arc::new(Mutex::new(Vec::<Vec<u8>>::new()));
        let cap_flag = Arc::clone(&capture_local_update);
        let cap_buf = Arc::clone(&captured_updates);
        let _ = doc.observe_update_v1(observer_key.as_str(), move |_txn, event| {
            if cap_flag.load(Ordering::Relaxed) && !event.update.is_empty() {
                lock_updates(&cap_buf).push(event.update.clone());
            }
        });

        let undo_options = yrs::undo::Options {
            capture_timeout_millis: 500,
            tracked_origins: HashSet::from([Origin::from(local_origin.as_slice())]),
            capture_transaction: None,
            timestamp: Arc::new(|| {
                u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or(0)
            }),
            init_undo_stack: Vec::new(),
            init_redo_stack: Vec::new(),
        };
        let mut undo_manager = UndoManager::with_options(undo_options);
        undo_manager.expand_scope(&doc, &fragment);
        if include_page_blocks {
            undo_manager.expand_scope(&doc, &doc.get_or_insert_map(planrs_crdt::PAGE_BLOCKS_ROOT));
            undo_manager.expand_scope(
                &doc,
                &doc.get_or_insert_array(planrs_crdt::PAGE_BLOCK_ORDER_ROOT),
            );
            undo_manager.expand_scope(
                &doc,
                &doc.get_or_insert_map(planrs_crdt::BLOCK_PARENTS_ROOT),
            );
            undo_manager.expand_scope(&doc, &doc.get_or_insert_map(planrs_crdt::FIELDS_ROOT));
            undo_manager.expand_scope(
                &doc,
                &doc.get_or_insert_xml_fragment(planrs_crdt::LABELS_ROOT),
            );
        }

        Self {
            doc,
            fragment,
            doc_is_utf16,
            observer_key,
            local_origin,
            label_binding,
            undo_manager,
            dirty,
            capture_local_update,
            suppress_dirty,
            captured_updates,
        }
    }

    fn resolve_fragment<T: ReadTxn>(&self, txn: &T) -> Option<XmlFragmentRef> {
        let Some(binding) = &self.label_binding else {
            return Some(self.fragment.clone());
        };
        let label = planrs_crdt::label_element(txn, &binding.id)?;
        let doc_el = planrs_crdt::label_doc(txn, &label)?;
        if AsRef::<Branch>::as_ref(&doc_el).id() != binding.doc_branch_id {
            return None;
        }
        Some(AsRef::<XmlFragmentRef>::as_ref(&doc_el).clone())
    }

    pub fn client_id(&self) -> u64 {
        self.doc.client_id().get()
    }

    pub fn encode_state(&self) -> Vec<u8> {
        self.doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default())
    }

    pub fn to_pm_doc_json(&self) -> Result<String, String> {
        let txn = self.doc.transact();
        let pm = self.resolve_fragment(&txn).map_or_else(
            || PmNode {
                kind: "doc".to_owned(),
                attrs: None,
                content: Some(Vec::new()),
                text: None,
                marks: None,
            },
            |frag| read_fragment_doc(&txn, &frag),
        );
        serde_json::to_string(&pm).map_err(|e| e.to_string())
    }

    pub fn set_pm_doc_json(&mut self, doc_json: &str) -> Result<Vec<u8>, String> {
        let pm: PmNode = parse_json_unbounded(doc_json)?;
        let children = pm.content.unwrap_or_default();
        self.run_local_txn(|txn, fragment, doc_is_utf16| {
            let len = fragment.len(txn);
            if len > 0 {
                fragment.remove_range(txn, 0, len);
            }
            insert_pm_nodes(txn, fragment, 0, doc_is_utf16, &children);
            Ok(())
        })
    }

    fn drain_captured_updates(&self) -> Result<Vec<u8>, String> {
        let chunks = std::mem::take(&mut *lock_updates(&self.captured_updates));
        if chunks.is_empty() {
            return Ok(Vec::new());
        }
        if chunks.len() == 1 {
            return Ok(chunks.into_iter().next().unwrap_or_default());
        }
        yrs::merge_updates_v1(chunks).map_err(|e| e.to_string())
    }

    fn run_local_txn<F>(&self, f: F) -> Result<Vec<u8>, String>
    where
        F: FnOnce(&mut TransactionMut<'_>, &XmlFragmentRef, bool) -> Result<(), String>,
    {
        self.run_local_txn_with_origin(self.local_origin.as_slice(), f)
    }

    fn run_local_txn_with_origin<F>(&self, origin: &[u8], f: F) -> Result<Vec<u8>, String>
    where
        F: FnOnce(&mut TransactionMut<'_>, &XmlFragmentRef, bool) -> Result<(), String>,
    {
        lock_updates(&self.captured_updates).clear();
        self.suppress_dirty.store(true, Ordering::Relaxed);
        self.capture_local_update.store(true, Ordering::Relaxed);
        let result = {
            let mut txn = self.doc.transact_mut_with(origin);
            if let Some(frag) = self.resolve_fragment(&txn) {
                f(&mut txn, &frag, self.doc_is_utf16)
            } else {
                Ok(())
            }
        };
        self.capture_local_update.store(false, Ordering::Relaxed);
        self.suppress_dirty.store(false, Ordering::Relaxed);
        result?;
        self.drain_captured_updates()
    }

    fn perform_op(
        txn: &mut TransactionMut<'_>,
        fragment: &XmlFragmentRef,
        doc_is_utf16: bool,
        op: &LocalEditorOp,
    ) -> Result<(), String> {
        match op {
            LocalEditorOp::EditText {
                path,
                offset,
                delete,
                insert,
                marks,
                clear_marks,
            } => {
                let text = if let Ok(t) = text_at(txn, fragment, path) {
                    t
                } else {
                    let (&last, parent) = path
                        .split_last()
                        .ok_or_else(|| "empty editText path".to_owned())?;
                    let holder = holder_at(txn, fragment, parent)?;
                    if last == holder.len(txn) {
                        holder.insert(txn, last, XmlTextPrelim::new(""))
                    } else {
                        return Err(format!("missing xml text at index {last}"));
                    }
                };
                let existing = text.get_string(txn);
                let (start_doc, del_doc) =
                    utf16_range_to_doc(doc_is_utf16, &existing, *offset, *delete);
                if del_doc > 0 {
                    text.remove_range(txn, start_doc, del_doc);
                }
                if !insert.is_empty() {
                    let attrs = attrs_from_marks(marks, clear_marks);
                    if attrs.is_empty() {
                        text.insert(txn, start_doc, insert);
                    } else {
                        text.insert_with_attributes(txn, start_doc, insert, attrs);
                    }
                }
                Ok(())
            }
            LocalEditorOp::FormatText {
                path,
                offset,
                len,
                mark,
                attrs,
            } => {
                if *len == 0 {
                    return Ok(());
                }
                let text = text_at(txn, fragment, path)?;
                let existing = text.get_string(txn);
                let (start_doc, len_doc) =
                    utf16_range_to_doc(doc_is_utf16, &existing, *offset, *len);
                if len_doc == 0 {
                    return Ok(());
                }
                let mut fmt = yrs::types::Attrs::new();
                let val = match attrs {
                    None | Some(Value::Null) => Any::Null,
                    Some(v @ Value::Object(_)) => json_to_any(v),
                    Some(_) => Any::Map(Arc::new(HashMap::new())),
                };
                fmt.insert(Arc::<str>::from(mark.as_str()), val);
                text.format(txn, start_doc, len_doc, fmt);
                Ok(())
            }
            LocalEditorOp::SetAttr { path, key, value } => {
                let el = element_at(txn, fragment, path)?;
                match value {
                    None | Some(Value::Null) => {
                        el.remove_attribute(txn, key);
                    }
                    Some(v) => {
                        el.insert_attribute(txn, key.as_str(), json_to_any(v));
                    }
                }
                Ok(())
            }
            LocalEditorOp::SplitBlock {
                parent_path,
                child_idx,
                xml_child_idx,
                offset,
                new_tag,
                new_attrs,
            } => {
                let parent = holder_at(txn, fragment, parent_path)?;
                let Some(XmlOut::Element(block)) = parent.get(txn, *child_idx) else {
                    return Err(format!("splitBlock missing element at {child_idx}"));
                };
                let block_holder = AsRef::<XmlFragmentRef>::as_ref(&block).clone();
                let block_len = block_holder.len(txn);
                let new_el = parent.insert(
                    txn,
                    child_idx.saturating_add(1),
                    XmlElementPrelim::empty(new_tag.as_str()),
                );
                for (k, v) in new_attrs {
                    if !v.is_null() && k != "ychange" {
                        new_el.insert_attribute(txn, k.as_str(), json_to_any(v));
                    }
                }
                let new_holder = AsRef::<XmlFragmentRef>::as_ref(&new_el).clone();
                let mut dest_idx = 0_u32;
                let mut move_start = *xml_child_idx;
                if *xml_child_idx < block_len
                    && let Some(XmlOut::Text(src_text)) = block_holder.get(txn, *xml_child_idx)
                {
                    let (split_doc, tail_runs) =
                        extract_formatted_tail(txn, &src_text, doc_is_utf16, *offset);
                    let tail_doc_len = src_text.len(txn).saturating_sub(split_doc);
                    if tail_doc_len > 0 {
                        src_text.remove_range(txn, split_doc, tail_doc_len);
                    }
                    if !tail_runs.is_empty() {
                        let dest_text = new_holder.insert(txn, dest_idx, XmlTextPrelim::new(""));
                        append_xml_text_tail(txn, &dest_text, &tail_runs, doc_is_utf16);
                        dest_idx = dest_idx.saturating_add(1);
                    }
                    move_start = xml_child_idx.saturating_add(1);
                }
                if move_start < block_len {
                    let trailing: Vec<XmlOut> = (move_start..block_len)
                        .filter_map(|i| block_holder.get(txn, i))
                        .collect();
                    for item in &trailing {
                        copy_xml_out(txn, &new_holder, dest_idx, item, doc_is_utf16);
                        dest_idx = dest_idx.saturating_add(1);
                    }
                    block_holder.remove_range(
                        txn,
                        move_start,
                        block_len.saturating_sub(move_start),
                    );
                }
                Ok(())
            }
            LocalEditorOp::JoinBlocks {
                parent_path,
                first_child_idx,
            } => {
                let parent = holder_at(txn, fragment, parent_path)?;
                let second_idx = first_child_idx.saturating_add(1);
                let Some(XmlOut::Element(first)) = parent.get(txn, *first_child_idx) else {
                    return Err(format!(
                        "joinBlocks missing first element at {first_child_idx}"
                    ));
                };
                let Some(XmlOut::Element(second)) = parent.get(txn, second_idx) else {
                    return Err(format!("joinBlocks missing second element at {second_idx}"));
                };
                let first_holder = AsRef::<XmlFragmentRef>::as_ref(&first).clone();
                let second_holder = AsRef::<XmlFragmentRef>::as_ref(&second).clone();
                let second_children: Vec<XmlOut> = second_holder.children(txn).collect();
                for item in &second_children {
                    let first_len = first_holder.len(txn);
                    if let XmlOut::Text(src_text) = item
                        && first_len > 0
                        && let Some(XmlOut::Text(dest_text)) =
                            first_holder.get(txn, first_len.saturating_sub(1))
                    {
                        let runs = extract_all_runs(txn, src_text);
                        append_xml_text_tail(txn, &dest_text, &runs, doc_is_utf16);
                        continue;
                    }
                    copy_xml_out(txn, &first_holder, first_len, item, doc_is_utf16);
                }
                parent.remove_range(txn, second_idx, 1);
                Ok(())
            }
            LocalEditorOp::ReplaceChildren {
                parent_path,
                start_idx,
                delete_count,
                nodes,
            } => {
                let holder = holder_at(txn, fragment, parent_path)?;
                if *delete_count > 0 {
                    let avail = holder.len(txn).saturating_sub(*start_idx);
                    let to_delete = (*delete_count).min(avail);
                    if to_delete > 0 {
                        holder.remove_range(txn, *start_idx, to_delete);
                    }
                }
                if !nodes.is_empty() {
                    insert_pm_nodes(txn, &holder, *start_idx, doc_is_utf16, nodes);
                }
                Ok(())
            }
        }
    }

    pub fn edit_text(
        &mut self,
        path: &[u32],
        offset_utf16: u32,
        delete_utf16: u32,
        insert: &str,
        marks_json: &str,
        clear_marks_json: &str,
    ) -> Result<Vec<u8>, String> {
        let marks: JsonMap<String, Value> = if marks_json.is_empty() || marks_json == "{}" {
            JsonMap::new()
        } else {
            serde_json::from_str(marks_json).map_err(|e| e.to_string())?
        };
        let clear_marks: Vec<String> = if clear_marks_json.is_empty() || clear_marks_json == "[]" {
            Vec::new()
        } else {
            serde_json::from_str(clear_marks_json).map_err(|e| e.to_string())?
        };
        let op = LocalEditorOp::EditText {
            path: path.to_vec(),
            offset: offset_utf16,
            delete: delete_utf16,
            insert: insert.to_owned(),
            marks,
            clear_marks,
        };
        self.run_local_txn(|txn, fragment, doc_is_utf16| {
            Self::perform_op(txn, fragment, doc_is_utf16, &op)
        })
    }

    pub fn format_text(
        &mut self,
        path: &[u32],
        offset_utf16: u32,
        len_utf16: u32,
        mark: &str,
        attrs_json: &str,
    ) -> Result<Vec<u8>, String> {
        let attrs = if attrs_json.is_empty() || attrs_json == "null" {
            None
        } else {
            Some(serde_json::from_str(attrs_json).map_err(|e| e.to_string())?)
        };
        let op = LocalEditorOp::FormatText {
            path: path.to_vec(),
            offset: offset_utf16,
            len: len_utf16,
            mark: mark.to_owned(),
            attrs,
        };
        self.run_local_txn(|txn, fragment, doc_is_utf16| {
            Self::perform_op(txn, fragment, doc_is_utf16, &op)
        })
    }

    pub fn set_element_attr(
        &mut self,
        path: &[u32],
        key: &str,
        value_json: &str,
    ) -> Result<Vec<u8>, String> {
        let value = if value_json.is_empty() || value_json == "null" {
            None
        } else {
            Some(serde_json::from_str(value_json).map_err(|e| e.to_string())?)
        };
        let op = LocalEditorOp::SetAttr {
            path: path.to_vec(),
            key: key.to_owned(),
            value,
        };
        self.run_local_txn(|txn, fragment, doc_is_utf16| {
            Self::perform_op(txn, fragment, doc_is_utf16, &op)
        })
    }

    pub fn split_block(
        &mut self,
        parent_path: &[u32],
        child_idx: u32,
        xml_child_idx: u32,
        offset_utf16: u32,
        new_tag: &str,
        new_attrs_json: &str,
    ) -> Result<Vec<u8>, String> {
        let new_attrs: JsonMap<String, Value> =
            if new_attrs_json.is_empty() || new_attrs_json == "{}" {
                JsonMap::new()
            } else {
                serde_json::from_str(new_attrs_json).map_err(|e| e.to_string())?
            };
        let op = LocalEditorOp::SplitBlock {
            parent_path: parent_path.to_vec(),
            child_idx,
            xml_child_idx,
            offset: offset_utf16,
            new_tag: new_tag.to_owned(),
            new_attrs,
        };
        self.run_local_txn(|txn, fragment, doc_is_utf16| {
            Self::perform_op(txn, fragment, doc_is_utf16, &op)
        })
    }

    pub fn join_blocks(
        &mut self,
        parent_path: &[u32],
        first_child_idx: u32,
    ) -> Result<Vec<u8>, String> {
        let op = LocalEditorOp::JoinBlocks {
            parent_path: parent_path.to_vec(),
            first_child_idx,
        };
        self.run_local_txn(|txn, fragment, doc_is_utf16| {
            Self::perform_op(txn, fragment, doc_is_utf16, &op)
        })
    }

    pub fn replace_children(
        &mut self,
        parent_path: &[u32],
        start_idx: u32,
        delete_count: u32,
        nodes_json: &str,
    ) -> Result<Vec<u8>, String> {
        let nodes: Vec<PmNode> = if nodes_json.is_empty() || nodes_json == "[]" {
            Vec::new()
        } else {
            parse_json_unbounded(nodes_json)?
        };
        let op = LocalEditorOp::ReplaceChildren {
            parent_path: parent_path.to_vec(),
            start_idx,
            delete_count,
            nodes,
        };
        self.run_local_txn(|txn, fragment, doc_is_utf16| {
            Self::perform_op(txn, fragment, doc_is_utf16, &op)
        })
    }

    pub fn apply_local_batch(&mut self, ops_json: &str) -> Result<Vec<u8>, String> {
        let ops: Vec<LocalEditorOp> = parse_json_unbounded(ops_json)?;
        if ops.is_empty() {
            return Ok(Vec::new());
        }
        self.run_local_txn(|txn, fragment, doc_is_utf16| {
            for op in &ops {
                Self::perform_op(txn, fragment, doc_is_utf16, op)?;
            }
            Ok(())
        })
    }

    pub fn apply_local_batch_no_history(&mut self, ops_json: &str) -> Result<Vec<u8>, String> {
        let ops: Vec<LocalEditorOp> = parse_json_unbounded(ops_json)?;
        if ops.is_empty() {
            return Ok(Vec::new());
        }
        self.run_local_txn_with_origin(COLLAB_SEED_ORIGIN, |txn, fragment, doc_is_utf16| {
            for op in &ops {
                Self::perform_op(txn, fragment, doc_is_utf16, op)?;
            }
            Ok(())
        })
    }

    pub fn apply_remote_update(&mut self, update: &[u8]) -> Result<String, String> {
        if update.is_empty() {
            return serde_json::to_string(&RemotePatch::None).map_err(|e| e.to_string());
        }
        lock_dirty(&self.dirty).clear();
        let decoded = Update::decode_v1(update).map_err(|e| e.to_string())?;
        self.doc
            .transact_mut()
            .apply_update(decoded)
            .map_err(|e| e.to_string())?;
        self.take_remote_patch_json()
    }

    pub fn take_remote_patch_json(&self) -> Result<String, String> {
        let taken = std::mem::take(&mut *lock_dirty(&self.dirty));
        if taken.is_empty() {
            return serde_json::to_string(&RemotePatch::None).map_err(|e| e.to_string());
        }
        let txn = self.doc.transact();
        let Some(frag) = self.resolve_fragment(&txn) else {
            return serde_json::to_string(&RemotePatch::None).map_err(|e| e.to_string());
        };
        let patch = if taken.full_refresh {
            RemotePatch::Full {
                doc: read_fragment_doc(&txn, &frag),
            }
        } else if !taken.root_splices.is_empty() {
            let mut covered_top = BTreeSet::new();
            let mut splices = Vec::with_capacity(taken.root_splices.len());
            let mut valid = true;
            for rec in &taken.root_splices {
                let mut nodes = Vec::with_capacity(usize::try_from(rec.insert_len).unwrap_or(0));
                for offset in 0..rec.insert_len {
                    let idx = rec.index.saturating_add(offset);
                    covered_top.insert(idx);
                    if let Some(XmlOut::Element(el)) = frag.get(&txn, idx) {
                        nodes.push(read_element(&txn, &el));
                    } else {
                        valid = false;
                        break;
                    }
                }
                if !valid {
                    break;
                }
                splices.push(RootSplice {
                    index: rec.index,
                    delete: rec.delete,
                    nodes,
                });
            }
            let has_extra_dirty = taken
                .dirty_paths
                .iter()
                .any(|p| p.first().is_some_and(|top| !covered_top.contains(top)));
            if valid && !has_extra_dirty {
                RemotePatch::RootSplices { splices }
            } else if valid {
                let mut merged: BTreeMap<u32, RootSplice> = BTreeMap::new();
                for s in splices {
                    merged.insert(s.index, s);
                }
                let mut ok = true;
                for p in &taken.dirty_paths {
                    let Some(&top) = p.first() else {
                        ok = false;
                        break;
                    };
                    if covered_top.contains(&top) {
                        continue;
                    }
                    if let Some(XmlOut::Element(el)) = frag.get(&txn, top) {
                        merged.entry(top).or_insert_with(|| RootSplice {
                            index: top,
                            delete: 1,
                            nodes: vec![read_element(&txn, &el)],
                        });
                    } else {
                        ok = false;
                        break;
                    }
                }
                if ok {
                    RemotePatch::RootSplices {
                        splices: merged.into_values().collect(),
                    }
                } else {
                    RemotePatch::Full {
                        doc: read_fragment_doc(&txn, &frag),
                    }
                }
            } else {
                RemotePatch::Full {
                    doc: read_fragment_doc(&txn, &frag),
                }
            }
        } else {
            let paths = prune_subsumed_paths(&taken.dirty_paths);
            let mut patches = Vec::with_capacity(paths.len());
            let mut ok = true;
            for path in paths {
                if let Ok(el) = element_at(&txn, &frag, &path) {
                    patches.push(SubtreePatch {
                        path,
                        node: read_element(&txn, &el),
                    });
                } else {
                    ok = false;
                    break;
                }
            }
            if ok {
                RemotePatch::Subtrees { patches }
            } else {
                RemotePatch::Full {
                    doc: read_fragment_doc(&txn, &frag),
                }
            }
        };
        serde_json::to_string(&patch).map_err(|e| e.to_string())
    }

    pub fn stop_capturing(&mut self) {
        self.undo_manager.reset();
    }

    pub fn can_undo(&self) -> bool {
        self.undo_manager.can_undo()
    }

    pub fn can_redo(&self) -> bool {
        self.undo_manager.can_redo()
    }

    #[must_use]
    pub fn undo_depth(&self) -> u32 {
        u32::try_from(self.undo_manager.undo_stack().len()).unwrap_or(u32::MAX)
    }

    #[must_use]
    pub fn redo_depth(&self) -> u32 {
        u32::try_from(self.undo_manager.redo_stack().len()).unwrap_or(u32::MAX)
    }

    pub fn clear_redo(&mut self) -> bool {
        if !self.undo_manager.can_redo() {
            return false;
        }
        self.undo_manager.clear_redo();
        true
    }

    #[must_use]
    pub fn has_content(&self) -> bool {
        let txn = self.doc.transact();
        self.resolve_fragment(&txn)
            .is_some_and(|frag| frag.len(&txn) > 0)
    }

    #[must_use]
    pub fn is_removed(&self) -> bool {
        if self.label_binding.is_none() {
            return false;
        }
        self.resolve_fragment(&self.doc.transact()).is_none()
    }

    pub fn raw_xml_tree_json(&self) -> Result<String, String> {
        let txn = self.doc.transact();
        let Some(frag) = self.resolve_fragment(&txn) else {
            return Ok("[]".to_owned());
        };
        let tree = read_raw_fragment_children(&txn, &frag);
        serde_json::to_string(&tree).map_err(|e| e.to_string())
    }

    pub fn undo(&mut self) -> Result<UndoOutput, String> {
        if self.is_removed() {
            return Ok(UndoOutput {
                changed: false,
                update: Vec::new(),
                patch_json: serde_json::to_string(&RemotePatch::None).map_err(|e| e.to_string())?,
            });
        }
        lock_dirty(&self.dirty).clear();
        lock_updates(&self.captured_updates).clear();
        self.capture_local_update.store(true, Ordering::Relaxed);
        let changed = self.undo_manager.undo_blocking();
        self.capture_local_update.store(false, Ordering::Relaxed);
        let update = self.drain_captured_updates()?;
        let patch_json = self.take_remote_patch_json()?;
        Ok(UndoOutput {
            changed,
            update,
            patch_json,
        })
    }

    pub fn redo(&mut self) -> Result<UndoOutput, String> {
        if self.is_removed() {
            return Ok(UndoOutput {
                changed: false,
                update: Vec::new(),
                patch_json: serde_json::to_string(&RemotePatch::None).map_err(|e| e.to_string())?,
            });
        }
        lock_dirty(&self.dirty).clear();
        lock_updates(&self.captured_updates).clear();
        self.capture_local_update.store(true, Ordering::Relaxed);
        let changed = self.undo_manager.redo_blocking();
        self.capture_local_update.store(false, Ordering::Relaxed);
        let update = self.drain_captured_updates()?;
        let patch_json = self.take_remote_patch_json()?;
        Ok(UndoOutput {
            changed,
            update,
            patch_json,
        })
    }

    pub fn encode_relative_position(
        &self,
        path: &[u32],
        offset_utf16: u32,
        assoc: i8,
    ) -> Result<Vec<u8>, String> {
        let txn = self.doc.transact();
        let frag = self
            .resolve_fragment(&txn)
            .ok_or_else(|| "bound label removed".to_owned())?;
        encode_relative_in_fragment(&txn, &frag, self.doc_is_utf16, path, offset_utf16, assoc)
    }

    pub fn decode_relative_position(&self, encoded: &[u8]) -> Result<String, String> {
        let txn = self.doc.transact();
        let frag = self
            .resolve_fragment(&txn)
            .ok_or_else(|| "bound label removed".to_owned())?;
        decode_relative_in_fragment(&txn, &frag, self.doc_is_utf16, encoded)
    }

    #[cfg(test)]
    pub fn with_client_id(client_id: u64, root_name: &str) -> Self {
        let doc = Doc::with_options(Options {
            client_id: yrs::block::ClientID::new(client_id),
            offset_kind: OffsetKind::Bytes,
            ..Options::default()
        });
        Self::from_doc(doc, root_name)
    }
}

fn encode_relative_in_fragment<T: ReadTxn>(
    txn: &T,
    fragment: &XmlFragmentRef,
    doc_is_utf16: bool,
    path: &[u32],
    offset_utf16: u32,
    assoc: i8,
) -> Result<Vec<u8>, String> {
    let assoc = if assoc < 0 {
        Assoc::Before
    } else {
        Assoc::After
    };
    let sticky = if path.is_empty() {
        fragment.sticky_index(txn, offset_utf16, assoc)
    } else {
        let (&last, parent) = path.split_last().ok_or_else(|| "empty path".to_owned())?;
        let holder = holder_at(txn, fragment, parent)?;
        match holder.get(txn, last) {
            Some(XmlOut::Text(text)) => {
                let s = text.get_string(txn);
                let doc_off = utf16_to_doc_offset(doc_is_utf16, &s, offset_utf16);
                text.sticky_index(txn, doc_off, assoc)
            }
            Some(XmlOut::Element(el)) => {
                let inner = AsRef::<XmlFragmentRef>::as_ref(&el);
                inner.sticky_index(txn, offset_utf16, assoc)
            }
            _ => return Err(format!("invalid relative position path index {last}")),
        }
    };
    let sticky = sticky.ok_or_else(|| "could not create sticky index".to_owned())?;
    Ok(sticky.encode_v1())
}

fn decode_relative_in_fragment<T: ReadTxn>(
    txn: &T,
    fragment: &XmlFragmentRef,
    doc_is_utf16: bool,
    encoded: &[u8],
) -> Result<String, String> {
    let sticky = StickyIndex::decode_v1(encoded).map_err(|e| e.to_string())?;
    let Some(place) = sticky.get_offset(txn) else {
        return Ok("null".to_owned());
    };
    let Some(path) = find_branch_path_upward(txn, fragment, place.branch) else {
        return Ok("null".to_owned());
    };
    let offset = if let Ok(text) = text_at(txn, fragment, &path) {
        let s = text.get_string(txn);
        doc_to_utf16_offset(doc_is_utf16, &s, place.index)
    } else {
        place.index
    };
    serde_json::to_string(&DecodedRelativePosition { path, offset }).map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum RawXmlNode {
    Element {
        tag: String,
        attrs: JsonMap<String, Value>,
        children: Vec<Self>,
    },
    Text {
        deltas: Vec<RawTextDelta>,
    },
    Unknown,
}

#[derive(Serialize)]
struct RawTextDelta {
    #[serde(rename = "isString")]
    is_string: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    attrs: Option<JsonMap<String, Value>>,
}

fn read_raw_xml_out<T: ReadTxn>(txn: &T, out: &XmlOut) -> RawXmlNode {
    match out {
        XmlOut::Element(el) => {
            let mut attrs = JsonMap::new();
            for (k, v) in el.attributes(txn) {
                let json = match v {
                    Out::Any(any) => any_to_json(&any),
                    _ => Value::Null,
                };
                attrs.insert(k.to_owned(), json);
            }
            let holder = AsRef::<XmlFragmentRef>::as_ref(el);
            let children = read_raw_fragment_children(txn, holder);
            RawXmlNode::Element {
                tag: el.tag().to_string(),
                attrs,
                children,
            }
        }
        XmlOut::Text(text) => {
            let mut deltas = Vec::new();
            for chunk in text.diff(txn, YChange::identity) {
                let attrs = chunk.attributes.and_then(|boxed| {
                    if boxed.is_empty() {
                        return None;
                    }
                    let mut map = JsonMap::new();
                    for (k, v) in boxed.iter() {
                        map.insert(k.to_string(), any_to_json(v));
                    }
                    Some(map)
                });
                match chunk.insert {
                    Out::Any(Any::String(s)) => deltas.push(RawTextDelta {
                        is_string: true,
                        text: Some(s.to_string()),
                        attrs,
                    }),
                    _ => deltas.push(RawTextDelta {
                        is_string: false,
                        text: None,
                        attrs,
                    }),
                }
            }
            RawXmlNode::Text { deltas }
        }
        XmlOut::Fragment(_) => RawXmlNode::Unknown,
    }
}

fn read_raw_fragment_children<T: ReadTxn>(txn: &T, fragment: &XmlFragmentRef) -> Vec<RawXmlNode> {
    fragment
        .children(txn)
        .map(|child| read_raw_xml_out(txn, &child))
        .collect()
}

#[derive(Default)]
struct LabelsDirty {
    structural: bool,
    touched: BTreeSet<String>,
}

#[derive(Serialize)]
struct LabelsChangedPayload {
    structural: bool,
    touched: Vec<String>,
}

pub struct LabelsWatcherCore {
    _doc: Doc,
    fragment: XmlFragmentRef,
    observer_key: String,
    dirty: Arc<Mutex<LabelsDirty>>,
}

impl Drop for LabelsWatcherCore {
    fn drop(&mut self) {
        let _ = self.fragment.unobserve_deep(self.observer_key.as_str());
    }
}

impl LabelsWatcherCore {
    pub fn new(doc: &Doc) -> Self {
        let fragment = doc.get_or_insert_xml_fragment(planrs_crdt::LABELS_ROOT);
        let observer_key = format!(
            "planrs_labels_watcher_{}",
            NEXT_OBSERVER_ID.fetch_add(1, Ordering::Relaxed)
        );
        let dirty = Arc::new(Mutex::new(LabelsDirty::default()));
        let dirty_cb = Arc::clone(&dirty);
        let frag_cb = fragment.clone();
        fragment.observe_deep(observer_key.as_str(), move |txn, events| {
            let mut state = dirty_cb
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            for event in events.iter() {
                let path = event.path();
                if path.is_empty() {
                    state.structural = true;
                    continue;
                }
                if path.len() == 1 {
                    state.structural = true;
                }
                if let Some(&PathSegment::Index(idx)) = path.front()
                    && let Some(XmlOut::Element(el)) = frag_cb.get(txn, idx)
                    && el.tag().as_ref() == "label"
                    && let Some(Out::Any(Any::String(id))) = el.get_attribute(txn, "id")
                    && !id.is_empty()
                {
                    state.touched.insert(id.to_string());
                }
            }
        });
        Self {
            _doc: doc.clone(),
            fragment,
            observer_key,
            dirty,
        }
    }

    pub fn take_changed_json(&self) -> Result<String, String> {
        let taken = {
            let mut guard = self
                .dirty
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            std::mem::take(&mut *guard)
        };
        let payload = LabelsChangedPayload {
            structural: taken.structural,
            touched: taken.touched.into_iter().collect(),
        };
        serde_json::to_string(&payload).map_err(|e| e.to_string())
    }
}

#[must_use]
pub fn has_label(doc: &Doc, label_id: &str) -> bool {
    let txn = doc.transact();
    planrs_crdt::label_element(&txn, label_id)
        .and_then(|label| planrs_crdt::label_doc(&txn, &label))
        .is_some()
}

pub fn ensure_label_in_doc(doc: &Doc, label_id: &str) -> bool {
    {
        let txn = doc.transact();
        if planrs_crdt::label_element(&txn, label_id)
            .and_then(|label| planrs_crdt::label_doc(&txn, &label))
            .is_some()
        {
            return false;
        }
    }
    let mut txn = doc.transact_mut();
    let _ = planrs_crdt::ensure_label_doc(&mut txn, label_id);
    true
}

pub fn write_label_pm_doc_json(doc: &Doc, label_id: &str, doc_json: &str) -> Result<(), String> {
    let pm: PmNode = parse_json_unbounded(doc_json)?;
    let children = pm.content.unwrap_or_default();
    let doc_is_utf16 = doc.offset_kind() == OffsetKind::Utf16;
    let mut txn = doc.transact_mut();
    let doc_el = planrs_crdt::ensure_label_doc(&mut txn, label_id);
    let holder = AsRef::<XmlFragmentRef>::as_ref(&doc_el).clone();
    let len = holder.len(&txn);
    if len > 0 {
        holder.remove_range(&mut txn, 0, len);
    }
    insert_pm_nodes(&mut txn, &holder, 0, doc_is_utf16, &children);
    Ok(())
}

pub fn write_label_content(
    doc: &Doc,
    label_id: &str,
    rich_text: Option<&str>,
    plain: Option<&str>,
) -> Result<(), String> {
    let mut txn = doc.transact_mut();
    planrs_crdt::write_label_content(&mut txn, label_id, rich_text, plain)
        .map_err(|e| e.to_string())
}

pub fn label_pm_doc_json(doc: &Doc, label_id: &str) -> Result<String, String> {
    let txn = doc.transact();
    let Some(label) = planrs_crdt::label_element(&txn, label_id) else {
        return Ok("null".to_owned());
    };
    let Some(doc_el) = planrs_crdt::label_doc(&txn, &label) else {
        return Ok("null".to_owned());
    };
    let holder = AsRef::<XmlFragmentRef>::as_ref(&doc_el);
    let pm = read_fragment_doc(&txn, holder);
    serde_json::to_string(&pm).map_err(|e| e.to_string())
}

pub fn label_raw_xml_tree_json(doc: &Doc, label_id: &str) -> Result<String, String> {
    let txn = doc.transact();
    let Some(label) = planrs_crdt::label_element(&txn, label_id) else {
        return Ok("null".to_owned());
    };
    let Some(doc_el) = planrs_crdt::label_doc(&txn, &label) else {
        return Ok("null".to_owned());
    };
    let holder = AsRef::<XmlFragmentRef>::as_ref(&doc_el);
    let tree = read_raw_fragment_children(&txn, holder);
    serde_json::to_string(&tree).map_err(|e| e.to_string())
}

pub fn encode_label_relative_position(
    doc: &Doc,
    label_id: &str,
    path: &[u32],
    offset_utf16: u32,
    assoc: i8,
) -> Result<Vec<u8>, String> {
    let doc_is_utf16 = doc.offset_kind() == OffsetKind::Utf16;
    let txn = doc.transact();
    let label = planrs_crdt::label_element(&txn, label_id)
        .ok_or_else(|| format!("missing label '{label_id}'"))?;
    let doc_el = planrs_crdt::label_doc(&txn, &label)
        .ok_or_else(|| format!("missing label doc '{label_id}'"))?;
    let holder = AsRef::<XmlFragmentRef>::as_ref(&doc_el);
    encode_relative_in_fragment(&txn, holder, doc_is_utf16, path, offset_utf16, assoc)
}

pub fn decode_label_relative_position(
    doc: &Doc,
    label_id: &str,
    encoded: &[u8],
) -> Result<String, String> {
    let doc_is_utf16 = doc.offset_kind() == OffsetKind::Utf16;
    let txn = doc.transact();
    let Some(label) = planrs_crdt::label_element(&txn, label_id) else {
        return Ok("null".to_owned());
    };
    let Some(doc_el) = planrs_crdt::label_doc(&txn, &label) else {
        return Ok("null".to_owned());
    };
    let holder = AsRef::<XmlFragmentRef>::as_ref(&doc_el);
    decode_relative_in_fragment(&txn, holder, doc_is_utf16, encoded)
}

#[must_use]
pub fn root_has_content(doc: &Doc, root_name: &str) -> bool {
    let txn = doc.transact();
    let Some(fragment) = txn.get_xml_fragment(root_name) else {
        return false;
    };
    fragment.len(&txn) > 0
}

#[must_use]
pub fn root_has_text(doc: &Doc, root_name: &str) -> bool {
    let txn = doc.transact();
    let Some(fragment) = txn.get_xml_fragment(root_name) else {
        return false;
    };
    let mut text = String::new();
    for child in fragment.children(&txn) {
        plain_text_of_xml(&txn, &child, &mut text);
    }
    text.replace('\u{200b}', "").trim() != ""
}

pub fn root_pm_doc_json(doc: &Doc, root_name: &str) -> Result<String, String> {
    let txn = doc.transact();
    let Some(fragment) = txn.get_xml_fragment(root_name) else {
        return Ok(r#"{"type":"doc","content":[]}"#.to_owned());
    };
    let pm = read_fragment_doc(&txn, &fragment);
    serde_json::to_string(&pm).map_err(|e| e.to_string())
}

pub fn root_raw_xml_tree_json(doc: &Doc, root_name: &str) -> Result<String, String> {
    let txn = doc.transact();
    let Some(fragment) = txn.get_xml_fragment(root_name) else {
        return Ok("[]".to_owned());
    };
    let tree = read_raw_fragment_children(&txn, &fragment);
    serde_json::to_string(&tree).map_err(|e| e.to_string())
}

pub fn write_root_pm_doc_json(doc: &Doc, root_name: &str, doc_json: &str) -> Result<(), String> {
    let pm: PmNode = parse_json_unbounded(doc_json)?;
    let children = pm.content.unwrap_or_default();
    let doc_is_utf16 = doc.offset_kind() == OffsetKind::Utf16;
    let fragment = doc.get_or_insert_xml_fragment(root_name.to_owned());
    let mut txn = doc.transact_mut();
    let len = fragment.len(&txn);
    if len > 0 {
        fragment.remove_range(&mut txn, 0, len);
    }
    insert_pm_nodes(&mut txn, &fragment, 0, doc_is_utf16, &children);
    Ok(())
}

#[must_use]
pub fn is_section_seeded(doc: &Doc, section_key: &str) -> bool {
    let txn = doc.transact();
    let Some(meta) = txn.get_map(COLLAB_META_ROOT) else {
        return false;
    };
    let flag = format!("seeded:{section_key}");
    matches!(
        meta.get(&txn, flag.as_str()),
        Some(Out::Any(Any::Bool(true)))
    )
}

#[must_use]
pub fn has_section_seed_entry(doc: &Doc, section_key: &str) -> bool {
    let txn = doc.transact();
    let Some(meta) = txn.get_map(COLLAB_META_ROOT) else {
        return false;
    };
    let flag = format!("seeded:{section_key}");
    meta.get(&txn, flag.as_str()).is_some()
}

pub fn set_section_seeded(doc: &Doc, section_key: &str, value: bool) {
    let meta = doc.get_or_insert_map(COLLAB_META_ROOT);
    let flag = format!("seeded:{section_key}");
    let mut txn = doc.transact_mut();
    meta.insert(&mut txn, flag, value);
}

pub fn claim_seed_token(doc: &Doc, section_key: &str, token: &str) -> bool {
    let meta = doc.get_or_insert_map(COLLAB_META_ROOT);
    let flag = format!("seeded:{section_key}");
    let mut txn = doc.transact_mut();
    meta.insert(&mut txn, flag.as_str(), token);
    matches!(
        meta.get(&txn, flag.as_str()),
        Some(Out::Any(Any::String(stored))) if stored.as_ref() == token
    )
}

#[must_use]
pub fn seed_token_matches(doc: &Doc, section_key: &str, token: &str) -> bool {
    let txn = doc.transact();
    let Some(meta) = txn.get_map(COLLAB_META_ROOT) else {
        return false;
    };
    let flag = format!("seeded:{section_key}");
    matches!(
        meta.get(&txn, flag.as_str()),
        Some(Out::Any(Any::String(stored))) if stored.as_ref() == token
    )
}

pub fn seed_root_if_empty(
    doc: &Doc,
    root_name: &str,
    section_key: &str,
    doc_json: &str,
    flow: bool,
) -> Result<bool, String> {
    if is_section_seeded(doc, section_key) {
        return Ok(false);
    }
    let already_has_content = if flow {
        root_has_content(doc, root_name)
    } else {
        root_has_text(doc, root_name)
    };
    if already_has_content {
        set_section_seeded(doc, section_key, true);
        return Ok(false);
    }
    let pm: PmNode = parse_json_unbounded(doc_json)?;
    let children = pm.content.unwrap_or_default();
    let doc_is_utf16 = doc.offset_kind() == OffsetKind::Utf16;
    let fragment = doc.get_or_insert_xml_fragment(root_name.to_owned());
    let meta = doc.get_or_insert_map(COLLAB_META_ROOT);
    let flag = format!("seeded:{section_key}");
    let mut txn = doc.transact_mut_with(COLLAB_SEED_ORIGIN);
    insert_pm_nodes(&mut txn, &fragment, 0, doc_is_utf16, &children);
    meta.insert(&mut txn, flag, true);
    Ok(true)
}

fn plain_text_of_xml<T: ReadTxn>(txn: &T, out: &XmlOut, buf: &mut String) {
    match out {
        XmlOut::Text(text) => {
            for chunk in text.diff(txn, YChange::identity) {
                if let Out::Any(Any::String(s)) = chunk.insert {
                    buf.push_str(&s);
                }
            }
        }
        XmlOut::Element(el) => {
            let holder = AsRef::<XmlFragmentRef>::as_ref(el);
            for child in holder.children(txn) {
                plain_text_of_xml(txn, &child, buf);
            }
        }
        XmlOut::Fragment(_) => {}
    }
}

#[must_use]
pub fn has_body_content(doc: &Doc) -> bool {
    let txn = doc.transact();
    let Some(body) = txn.get_xml_fragment("text:body") else {
        return false;
    };
    body.len(&txn) > 0
}

pub fn read_body_section_content_json(doc: &Doc, section_id: &str) -> Result<String, String> {
    let txn = doc.transact();
    let Some(body) = txn.get_xml_fragment("text:body") else {
        return Ok("null".to_owned());
    };
    if body.len(&txn) == 0 {
        return Ok("null".to_owned());
    }
    let mut matched: Option<XmlElementRef> = None;
    for child in body.children(&txn) {
        if let XmlOut::Element(el) = child
            && el.tag().as_ref() == "section"
            && matches!(
                el.get_attribute(&txn, "id"),
                Some(Out::Any(Any::String(id))) if id.as_ref() == section_id
            )
        {
            matched = Some(el);
            break;
        }
    }
    let Some(section) = matched else {
        return Ok("null".to_owned());
    };
    let is_heading = matches!(
        section.get_attribute(&txn, "kind"),
        Some(Out::Any(Any::String(kind))) if kind.as_ref() == "heading"
    );
    let holder = AsRef::<XmlFragmentRef>::as_ref(&section);
    if is_heading {
        let mut level: i64 = 2;
        let mut parts: Vec<String> = Vec::new();
        for (idx, child) in holder.children(&txn).enumerate() {
            if idx == 0
                && let XmlOut::Element(el) = &child
                && el.tag().as_ref() == "h"
                && let Some(Out::Any(Any::Number(num))) = el.get_attribute(&txn, "level")
            {
                let parsed = match num {
                    Number::Int(i) => Some(i),
                    Number::Float(f) if f.fract() == 0.0 => {
                        #[expect(
                            clippy::cast_possible_truncation,
                            reason = "heading level already checked to be integral"
                        )]
                        let i = f as i64;
                        Some(i)
                    }
                    Number::Float(_) => None,
                };
                if let Some(v) = parsed
                    && (1..=3).contains(&v)
                {
                    level = v;
                }
            }
            let mut text = String::new();
            plain_text_of_xml(&txn, &child, &mut text);
            parts.push(text);
        }
        let value = serde_json::json!({
            "kind": "heading",
            "level": level,
            "text": parts.join(" "),
        });
        return serde_json::to_string(&value).map_err(|e| e.to_string());
    }
    let mut content: Vec<PmNode> = Vec::new();
    for child in holder.children(&txn) {
        match child {
            XmlOut::Element(el) => content.push(read_element(&txn, &el)),
            XmlOut::Text(text) => read_text_runs(&txn, &text, &mut content),
            XmlOut::Fragment(_) => {}
        }
    }
    if content.is_empty() {
        content.push(PmNode {
            kind: "p".to_owned(),
            attrs: None,
            content: None,
            text: None,
            marks: None,
        });
    }
    let doc_node = PmNode {
        kind: "doc".to_owned(),
        attrs: None,
        content: Some(content),
        text: None,
        marks: None,
    };
    let value = serde_json::json!({
        "kind": "text",
        "doc": doc_node,
    });
    serde_json::to_string(&value).map_err(|e| e.to_string())
}

#[cfg(target_arch = "wasm32")]
pub mod wasm {
    use wasm_bindgen::prelude::*;

    use super::{EditorBridgeCore, LabelsWatcherCore, UndoOutput};
    use crate::js_error;

    #[wasm_bindgen]
    pub struct WasmLabelsWatcher {
        inner: LabelsWatcherCore,
    }

    impl WasmLabelsWatcher {
        pub(crate) fn from_doc(doc: &yrs::Doc) -> Self {
            Self {
                inner: LabelsWatcherCore::new(doc),
            }
        }
    }

    #[wasm_bindgen]
    impl WasmLabelsWatcher {
        #[wasm_bindgen(js_name = takeChangedJson)]
        pub fn take_changed_json(&self) -> Result<String, JsValue> {
            self.inner.take_changed_json().map_err(js_error)
        }
    }

    #[wasm_bindgen]
    pub struct WasmEditorUndoResult {
        inner: UndoOutput,
    }

    #[wasm_bindgen]
    impl WasmEditorUndoResult {
        #[wasm_bindgen(getter)]
        #[must_use]
        pub fn changed(&self) -> bool {
            self.inner.changed
        }

        #[wasm_bindgen(getter)]
        #[must_use]
        pub fn update(&self) -> Vec<u8> {
            self.inner.update.clone()
        }

        #[wasm_bindgen(getter, js_name = patchJson)]
        #[must_use]
        pub fn patch_json(&self) -> String {
            self.inner.patch_json.clone()
        }
    }

    #[wasm_bindgen]
    pub struct WasmEditorBridge {
        inner: EditorBridgeCore,
    }

    impl WasmEditorBridge {
        pub(crate) fn from_doc(doc: yrs::Doc, root_name: &str, include_page_blocks: bool) -> Self {
            Self {
                inner: EditorBridgeCore::from_doc_with_options(doc, root_name, include_page_blocks),
            }
        }

        pub(crate) fn for_label(doc: yrs::Doc, label_id: &str) -> Result<Self, String> {
            Ok(Self {
                inner: EditorBridgeCore::for_label(doc, label_id)?,
            })
        }
    }

    #[wasm_bindgen]
    impl WasmEditorBridge {
        #[wasm_bindgen(constructor)]
        pub fn new(root_name: &str) -> Self {
            Self {
                inner: EditorBridgeCore::new(root_name),
            }
        }

        #[wasm_bindgen(js_name = fromState)]
        pub fn from_state(state: &[u8], root_name: &str) -> Result<Self, JsValue> {
            Ok(Self {
                inner: EditorBridgeCore::from_state(state, root_name).map_err(js_error)?,
            })
        }

        #[wasm_bindgen(getter, js_name = clientId)]
        #[must_use]
        pub fn client_id(&self) -> f64 {
            #[expect(
                clippy::cast_precision_loss,
                reason = "client ids in planrs stay within JS safe integer range"
            )]
            {
                self.inner.client_id() as f64
            }
        }

        #[wasm_bindgen(js_name = encodeState)]
        #[must_use]
        pub fn encode_state(&self) -> Vec<u8> {
            self.inner.encode_state()
        }

        #[wasm_bindgen(js_name = toPmDocJson)]
        pub fn to_pm_doc_json(&self) -> Result<String, JsValue> {
            self.inner.to_pm_doc_json().map_err(js_error)
        }

        #[wasm_bindgen(js_name = setPmDocJson)]
        pub fn set_pm_doc_json(&mut self, doc_json: &str) -> Result<Vec<u8>, JsValue> {
            self.inner.set_pm_doc_json(doc_json).map_err(js_error)
        }

        #[wasm_bindgen(js_name = editText)]
        pub fn edit_text(
            &mut self,
            path: &[u32],
            offset_utf16: u32,
            delete_utf16: u32,
            insert: &str,
            marks_json: &str,
            clear_marks_json: &str,
        ) -> Result<Vec<u8>, JsValue> {
            self.inner
                .edit_text(
                    path,
                    offset_utf16,
                    delete_utf16,
                    insert,
                    marks_json,
                    clear_marks_json,
                )
                .map_err(js_error)
        }

        #[wasm_bindgen(js_name = formatText)]
        pub fn format_text(
            &mut self,
            path: &[u32],
            offset_utf16: u32,
            len_utf16: u32,
            mark: &str,
            attrs_json: &str,
        ) -> Result<Vec<u8>, JsValue> {
            self.inner
                .format_text(path, offset_utf16, len_utf16, mark, attrs_json)
                .map_err(js_error)
        }

        #[wasm_bindgen(js_name = setElementAttr)]
        pub fn set_element_attr(
            &mut self,
            path: &[u32],
            key: &str,
            value_json: &str,
        ) -> Result<Vec<u8>, JsValue> {
            self.inner
                .set_element_attr(path, key, value_json)
                .map_err(js_error)
        }

        #[wasm_bindgen(js_name = splitBlock)]
        pub fn split_block(
            &mut self,
            parent_path: &[u32],
            child_idx: u32,
            xml_child_idx: u32,
            offset_utf16: u32,
            new_tag: &str,
            new_attrs_json: &str,
        ) -> Result<Vec<u8>, JsValue> {
            self.inner
                .split_block(
                    parent_path,
                    child_idx,
                    xml_child_idx,
                    offset_utf16,
                    new_tag,
                    new_attrs_json,
                )
                .map_err(js_error)
        }

        #[wasm_bindgen(js_name = joinBlocks)]
        pub fn join_blocks(
            &mut self,
            parent_path: &[u32],
            first_child_idx: u32,
        ) -> Result<Vec<u8>, JsValue> {
            self.inner
                .join_blocks(parent_path, first_child_idx)
                .map_err(js_error)
        }

        #[wasm_bindgen(js_name = replaceChildren)]
        pub fn replace_children(
            &mut self,
            parent_path: &[u32],
            start_idx: u32,
            delete_count: u32,
            nodes_json: &str,
        ) -> Result<Vec<u8>, JsValue> {
            self.inner
                .replace_children(parent_path, start_idx, delete_count, nodes_json)
                .map_err(js_error)
        }

        #[wasm_bindgen(js_name = applyLocalBatch)]
        pub fn apply_local_batch(&mut self, ops_json: &str) -> Result<Vec<u8>, JsValue> {
            self.inner.apply_local_batch(ops_json).map_err(js_error)
        }

        #[wasm_bindgen(js_name = applyLocalBatchNoHistory)]
        pub fn apply_local_batch_no_history(&mut self, ops_json: &str) -> Result<Vec<u8>, JsValue> {
            self.inner
                .apply_local_batch_no_history(ops_json)
                .map_err(js_error)
        }

        #[wasm_bindgen(js_name = applyRemoteUpdate)]
        pub fn apply_remote_update(&mut self, update: &[u8]) -> Result<String, JsValue> {
            self.inner.apply_remote_update(update).map_err(js_error)
        }

        #[wasm_bindgen(js_name = takeRemotePatch)]
        pub fn take_remote_patch(&self) -> Result<String, JsValue> {
            self.inner.take_remote_patch_json().map_err(js_error)
        }

        #[wasm_bindgen(js_name = stopCapturing)]
        pub fn stop_capturing(&mut self) {
            self.inner.stop_capturing();
        }

        #[wasm_bindgen(js_name = canUndo)]
        #[must_use]
        pub fn can_undo(&self) -> bool {
            self.inner.can_undo()
        }

        #[wasm_bindgen(js_name = canRedo)]
        #[must_use]
        pub fn can_redo(&self) -> bool {
            self.inner.can_redo()
        }

        #[wasm_bindgen(js_name = undoDepth)]
        #[must_use]
        pub fn undo_depth(&self) -> u32 {
            self.inner.undo_depth()
        }

        #[wasm_bindgen(js_name = redoDepth)]
        #[must_use]
        pub fn redo_depth(&self) -> u32 {
            self.inner.redo_depth()
        }

        #[wasm_bindgen(js_name = clearRedo)]
        pub fn clear_redo(&mut self) -> bool {
            self.inner.clear_redo()
        }

        #[wasm_bindgen(js_name = hasContent)]
        #[must_use]
        pub fn has_content(&self) -> bool {
            self.inner.has_content()
        }

        #[wasm_bindgen(js_name = isRemoved)]
        #[must_use]
        pub fn is_removed(&self) -> bool {
            self.inner.is_removed()
        }

        #[wasm_bindgen(js_name = rawXmlTreeJson)]
        pub fn raw_xml_tree_json(&self) -> Result<String, JsValue> {
            self.inner.raw_xml_tree_json().map_err(js_error)
        }

        #[wasm_bindgen]
        pub fn undo(&mut self) -> Result<WasmEditorUndoResult, JsValue> {
            Ok(WasmEditorUndoResult {
                inner: self.inner.undo().map_err(js_error)?,
            })
        }

        #[wasm_bindgen]
        pub fn redo(&mut self) -> Result<WasmEditorUndoResult, JsValue> {
            Ok(WasmEditorUndoResult {
                inner: self.inner.redo().map_err(js_error)?,
            })
        }

        #[wasm_bindgen(js_name = encodeRelativePosition)]
        pub fn encode_relative_position(
            &self,
            path: &[u32],
            offset_utf16: u32,
            assoc: i8,
        ) -> Result<Vec<u8>, JsValue> {
            self.inner
                .encode_relative_position(path, offset_utf16, assoc)
                .map_err(js_error)
        }

        #[wasm_bindgen(js_name = decodeRelativePosition)]
        pub fn decode_relative_position(&self, encoded: &[u8]) -> Result<String, JsValue> {
            self.inner
                .decode_relative_position(encoded)
                .map_err(js_error)
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::EditorBridgeCore;

    fn sample_flow_doc() -> Value {
        json!({
            "type": "doc",
            "content": [
                {
                    "type": "section",
                    "attrs": { "id": "s1", "kind": "heading" },
                    "content": [
                        {
                            "type": "h",
                            "attrs": { "level": 2 },
                            "content": [{ "type": "text", "text": "Hello 🚀 World" }]
                        }
                    ]
                },
                {
                    "type": "section",
                    "attrs": { "id": "s2", "kind": "text" },
                    "content": [
                        {
                            "type": "p",
                            "content": [
                                { "type": "text", "text": "Plain " },
                                { "type": "text", "text": "bold", "marks": [{ "type": "b" }] },
                                { "type": "text", "text": " " },
                                { "type": "mention", "attrs": { "user": "u1", "label": "@Alice" } },
                                { "type": "text", "text": " end" }
                            ]
                        }
                    ]
                }
            ]
        })
    }

    #[test]
    fn roundtrips_full_flow_schema_with_emoji_marks_and_atoms() -> Result<(), String> {
        let mut a = EditorBridgeCore::with_client_id(10, "text:body");
        let init = a.set_pm_doc_json(&sample_flow_doc().to_string())?;
        let b = EditorBridgeCore::from_state(&init, "text:body")?;
        let parsed: Value =
            serde_json::from_str(&b.to_pm_doc_json()?).map_err(|e| e.to_string())?;
        assert_eq!(parsed, sample_flow_doc());
        Ok(())
    }

    #[test]
    fn incremental_utf16_edit_mark_format_split_join_and_undo() -> Result<(), String> {
        let mut a = EditorBridgeCore::with_client_id(1, "text:body");
        let init = a.set_pm_doc_json(&sample_flow_doc().to_string())?;
        let mut b = EditorBridgeCore::from_state(&init, "text:body")?;

        let u1 = a.edit_text(&[0, 0, 0], 8, 0, "!", "{}", "[]")?;
        let patch_str = b.apply_remote_update(&u1)?;
        let patch: Value = serde_json::from_str(&patch_str).map_err(|e| e.to_string())?;
        assert_eq!(patch["kind"], "subtrees");
        assert_eq!(patch["patches"][0]["path"], json!([0, 0]));
        assert_eq!(
            patch["patches"][0]["node"]["content"][0]["text"],
            "Hello 🚀! World"
        );

        a.stop_capturing();
        let u2 = a.format_text(&[1, 0, 0], 0, 5, "i", "{}")?;
        let _ = b.apply_remote_update(&u2)?;

        a.stop_capturing();
        let u3 = a.split_block(&[1], 0, 0, 6, "p", "{}")?;
        let patch3: Value =
            serde_json::from_str(&b.apply_remote_update(&u3)?).map_err(|e| e.to_string())?;
        assert_eq!(patch3["kind"], "subtrees");
        assert_eq!(patch3["patches"][0]["path"], json!([1]));
        let doc_after_split: Value =
            serde_json::from_str(&b.to_pm_doc_json()?).map_err(|e| e.to_string())?;
        assert_eq!(
            doc_after_split["content"][1]["content"]
                .as_array()
                .map(Vec::len),
            Some(2)
        );
        assert_eq!(
            doc_after_split["content"][1]["content"][1]["content"][0]["text"],
            "bold"
        );
        assert_eq!(
            doc_after_split["content"][1]["content"][1]["content"][2]["type"],
            "mention"
        );

        a.stop_capturing();
        let u4 = a.join_blocks(&[1], 0)?;
        let _ = b.apply_remote_update(&u4)?;
        let doc_after_join: Value =
            serde_json::from_str(&b.to_pm_doc_json()?).map_err(|e| e.to_string())?;
        assert_eq!(
            doc_after_join["content"][1]["content"]
                .as_array()
                .map(Vec::len),
            Some(1)
        );

        let undone = a.undo()?;
        assert!(undone.changed);
        let _ = b.apply_remote_update(&undone.update)?;
        let doc_after_undo: Value =
            serde_json::from_str(&b.to_pm_doc_json()?).map_err(|e| e.to_string())?;
        assert_eq!(
            doc_after_undo["content"][1]["content"]
                .as_array()
                .map(Vec::len),
            Some(2)
        );
        let undone2 = a.undo()?;
        assert!(undone2.changed);
        let _ = b.apply_remote_update(&undone2.update)?;
        let doc_after_undo2: Value =
            serde_json::from_str(&b.to_pm_doc_json()?).map_err(|e| e.to_string())?;
        assert_eq!(
            doc_after_undo2["content"][1]["content"]
                .as_array()
                .map(Vec::len),
            Some(1)
        );
        Ok(())
    }

    #[test]
    fn relative_position_tracks_utf16_offset_across_concurrent_inserts() -> Result<(), String> {
        let mut a = EditorBridgeCore::with_client_id(1, "text:body");
        let init = a.set_pm_doc_json(&sample_flow_doc().to_string())?;
        let b = EditorBridgeCore::from_state(&init, "text:body")?;
        let rel = b.encode_relative_position(&[0, 0, 0], 9, 0)?;
        let u = a.edit_text(&[0, 0, 0], 0, 0, "🎉 ", "{}", "[]")?;
        let mut b = b;
        let _ = b.apply_remote_update(&u)?;
        let decoded: Value =
            serde_json::from_str(&b.decode_relative_position(&rel)?).map_err(|e| e.to_string())?;
        assert_eq!(decoded["path"], json!([0, 0, 0]));
        assert_eq!(decoded["offset"], 12);
        Ok(())
    }

    #[test]
    fn unified_crdt_document_shares_same_yrs_doc_without_mirror() -> Result<(), String> {
        let mut crdt = planrs_crdt::CrdtDocument::new();
        crdt.enable_update_recording();
        let mut bridge = EditorBridgeCore::from_doc(crdt.yrs_doc().clone(), "text:body");
        let _ = bridge.set_pm_doc_json(&sample_flow_doc().to_string())?;
        let recorded = crdt.take_recorded_update().map_err(|e| e.to_string())?;
        assert!(!recorded.is_empty());

        let mut peer_crdt =
            planrs_crdt::CrdtDocument::restore(&recorded, &[]).map_err(|e| e.to_string())?;
        let peer_bridge = EditorBridgeCore::from_doc(peer_crdt.yrs_doc().clone(), "text:body");
        let parsed: Value =
            serde_json::from_str(&peer_bridge.to_pm_doc_json()?).map_err(|e| e.to_string())?;
        assert_eq!(parsed, sample_flow_doc());

        peer_crdt
            .set_property("title", &json!("Updated title"))
            .map_err(|e| e.to_string())?;
        let patch: Value = serde_json::from_str(&peer_bridge.take_remote_patch_json()?)
            .map_err(|e| e.to_string())?;
        assert_eq!(patch["kind"], "none");
        Ok(())
    }

    #[test]
    fn label_bridge_undo_isolation_and_page_block_undo_restores_labels() -> Result<(), String> {
        let mut crdt = planrs_crdt::CrdtDocument::new();
        crdt.enable_update_recording();
        let ops: Vec<planrs_crdt::EditorBlockOp> = serde_json::from_value(json!([
            {
                "op": "insertBlocks",
                "blocks": [
                    { "id": "s1", "type": "text", "value": "" },
                    { "id": "cl1", "type": "checklist" }
                ]
            },
            {
                "op": "addInside",
                "items": [
                    {
                        "block": { "id": "e1", "type": "entry", "checked": false, "label": "Buy milk" },
                        "parent": "cl1"
                    }
                ]
            }
        ]))
        .map_err(|e| e.to_string())?;
        crdt.apply_editor_block_ops(&ops, None)
            .map_err(|e| e.to_string())?;
        let _ = crdt.take_recorded_update().map_err(|e| e.to_string())?;

        let watcher = super::LabelsWatcherCore::new(crdt.yrs_doc());
        let mut body_bridge =
            EditorBridgeCore::from_doc_with_options(crdt.yrs_doc().clone(), "text:body", true);
        let mut label_bridge = EditorBridgeCore::for_label(crdt.yrs_doc().clone(), "e1")?;
        assert!(!label_bridge.is_removed());

        let _ = label_bridge.edit_text(&[0, 0], 8, 0, " today", "{}", "[]")?;
        assert_eq!(body_bridge.undo_depth(), 0);
        assert_eq!(label_bridge.undo_depth(), 1);
        let label_events: Value =
            serde_json::from_str(&watcher.take_changed_json()?).map_err(|e| e.to_string())?;
        assert_eq!(label_events["touched"], json!(["e1"]));

        body_bridge.stop_capturing();
        let remove_ops: Vec<planrs_crdt::EditorBlockOp> =
            serde_json::from_value(json!([{ "op": "removeTrees", "ids": ["cl1"] }]))
                .map_err(|e| e.to_string())?;
        crdt.apply_editor_block_ops(&remove_ops, Some(super::EDITOR_LOCAL_ORIGIN))
            .map_err(|e| e.to_string())?;
        assert!(label_bridge.is_removed());
        assert!(!super::has_label(crdt.yrs_doc(), "e1"));
        assert_eq!(body_bridge.undo_depth(), 1);

        let undone = body_bridge.undo()?;
        assert!(undone.changed);
        assert!(super::has_label(crdt.yrs_doc(), "e1"));
        let restored_label: Value =
            serde_json::from_str(&super::label_pm_doc_json(crdt.yrs_doc(), "e1")?)
                .map_err(|e| e.to_string())?;
        assert_eq!(
            restored_label["content"][0]["content"][0]["text"],
            "Buy milk today"
        );
        Ok(())
    }

    #[test]
    fn dropping_removed_label_bridge_and_detached_watcher_is_safe() -> Result<(), String> {
        let mut crdt = planrs_crdt::CrdtDocument::new();
        crdt.enable_update_recording();
        let ops: Vec<planrs_crdt::EditorBlockOp> = serde_json::from_value(json!([
            { "op": "insertBlocks", "blocks": [{ "id": "cl1", "type": "checklist" }] },
            {
                "op": "addInside",
                "items": [
                    {
                        "block": { "id": "e1", "type": "entry", "checked": false, "label": "Buy milk" },
                        "parent": "cl1"
                    }
                ]
            }
        ]))
        .map_err(|e| e.to_string())?;
        crdt.apply_editor_block_ops(&ops, None)
            .map_err(|e| e.to_string())?;

        let watcher = super::LabelsWatcherCore::new(crdt.yrs_doc());
        let mut label_bridge = EditorBridgeCore::for_label(crdt.yrs_doc().clone(), "e1")?;
        let _ = label_bridge.edit_text(&[0, 0], 8, 0, "!", "{}", "[]")?;

        let mut peer = planrs_crdt::CrdtDocument::new();
        peer.apply_update(&crdt.encode_state())
            .map_err(|e| e.to_string())?;
        peer.enable_update_recording();
        let removal: Vec<planrs_crdt::EditorBlockOp> =
            serde_json::from_value(json!([{ "op": "removeTrees", "ids": ["e1"] }]))
                .map_err(|e| e.to_string())?;
        peer.apply_editor_block_ops(&removal, None)
            .map_err(|e| e.to_string())?;
        let update = peer.take_recorded_update().map_err(|e| e.to_string())?;

        crdt.apply_update(&update).map_err(|e| e.to_string())?;
        assert!(label_bridge.is_removed());
        assert!(!label_bridge.has_content());
        assert_eq!(label_bridge.raw_xml_tree_json()?, "[]");
        assert!(!label_bridge.undo()?.changed);

        drop(crdt);
        drop(label_bridge);
        drop(watcher);
        Ok(())
    }
}
