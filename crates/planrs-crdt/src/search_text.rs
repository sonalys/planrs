use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use planrs_api::{format_doc_search_marker_str, format_mention_search_marker};
use serde_json::Value;
use yrs::{
    Any, BranchID, Map, Out, ReadTxn, Transact, Xml as _, XmlFragmentRef, XmlOut, types::Event,
};

use crate::{
    BODY_ROOT, CrdtDocument, PROPERTIES_SECTION, any_to_json,
    blocks::{page_block_id, split_field_key, whole_block},
    labels::{LABEL_ELEMENT, LABEL_ID_ATTR, label_doc, label_element, label_elements},
    lock, rich_text_bridge,
};

pub const MAX_SEARCH_CHUNK_BYTES: usize = 32 * 1024;
pub const MAX_SEARCH_TEXT_BYTES: usize = 128 * 1024;

const PROPS_CHUNK_KEY: &str = "__props__";
const BODY_CHUNK_PREFIX: &str = "body:";
const BLOCK_CHUNK_PREFIX: &str = "block:";
const SECTION_CHUNK_PREFIX: &str = "section:";
const MAX_JSON_DEPTH: usize = 6;
const MAX_XML_PARENT_HOPS: usize = 64;

const SKIPPED_PROPERTY_KEYS: &[&str] = &[
    "content_type",
    "folder",
    "parent",
    "title",
    "source",
    "path",
    "referrers",
    "state",
    "media_type",
    "size",
    "sha256",
    "name",
];

const SKIPPED_ROW_KEYS: &[&str] = &["id", "type", "parent", "created", "order", "checked"];

const SKIPPED_JSON_KEYS: &[&str] = &[
    "$ref",
    "$user",
    "id",
    "type",
    "parent",
    "blob",
    "block",
    "color",
    "fill",
    "stroke",
    "text_color",
    "shape",
    "x",
    "y",
    "width",
    "height",
    "scale",
    "points",
    "start",
    "end",
    "start_anchor",
    "end_anchor",
    "group",
    "display",
    "displayWidth",
    "align",
    "layout",
    "basemap",
    "mapTheme",
    "projection",
    "lat",
    "lng",
];

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SearchTextDelta {
    pub upserts: Vec<(String, String)>,
    pub deletes: Vec<String>,
}

impl SearchTextDelta {
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.upserts.is_empty() && self.deletes.is_empty()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SearchTextUpdate {
    Replace(BTreeMap<String, String>),
    Patch(SearchTextDelta),
}

const DIRTY_FULL: u8 = 1 << 0;
const DIRTY_PROPS: u8 = 1 << 1;
const DIRTY_BLOCK_ORDER: u8 = 1 << 2;
const DIRTY_BODY_ORDER: u8 = 1 << 3;
const DIRTY_LABELS_ORDER: u8 = 1 << 4;

#[derive(Clone, Default)]
pub(crate) struct SearchTextDirty {
    flags: u8,
    pub(crate) blocks: BTreeSet<String>,
    pub(crate) body_nodes: BTreeSet<String>,
    pub(crate) sections: BTreeSet<String>,
}

impl SearchTextDirty {
    pub(crate) fn mark_full(&mut self) {
        self.flags |= DIRTY_FULL;
    }

    pub(crate) fn mark_props(&mut self) {
        self.flags |= DIRTY_PROPS;
    }

    pub(crate) fn mark_block_order(&mut self) {
        self.flags |= DIRTY_BLOCK_ORDER;
    }

    fn mark_body_order(&mut self) {
        self.flags |= DIRTY_BODY_ORDER;
    }

    fn mark_labels_order(&mut self) {
        self.flags |= DIRTY_LABELS_ORDER;
    }

    fn has(&self, mask: u8) -> bool {
        (self.flags & mask) != 0
    }

    pub(crate) fn any(&self) -> bool {
        self.flags != 0
            || !self.blocks.is_empty()
            || !self.body_nodes.is_empty()
            || !self.sections.is_empty()
    }

    pub(crate) fn clear(&mut self) {
        self.flags = 0;
        self.blocks.clear();
        self.body_nodes.clear();
        self.sections.clear();
    }
}

pub(crate) fn body_chunk_key_from_branch(branch: &yrs::branch::Branch) -> Option<String> {
    match branch.id() {
        BranchID::Nested(id) => Some(format!("{BODY_CHUNK_PREFIX}{}:{}", id.client, id.clock)),
        BranchID::Root(_) => None,
    }
}

fn xml_out_branch(node: &XmlOut) -> &yrs::branch::Branch {
    match node {
        XmlOut::Element(el) => AsRef::<yrs::branch::Branch>::as_ref(el),
        XmlOut::Fragment(frag) => AsRef::<yrs::branch::Branch>::as_ref(frag),
        XmlOut::Text(txt) => AsRef::<yrs::branch::Branch>::as_ref(txt),
    }
}

fn xml_out_parent(node: &XmlOut) -> Option<XmlOut> {
    match node {
        XmlOut::Element(el) => el.parent(),
        XmlOut::Fragment(frag) => frag.parent(),
        XmlOut::Text(txt) => txt.parent(),
    }
}

fn event_xml_target(event: &Event) -> Option<XmlOut> {
    match event {
        Event::XmlFragment(ev) => Some(ev.target().clone()),
        Event::XmlText(ev) => Some(XmlOut::Text(ev.target().clone())),
        _ => None,
    }
}

pub(crate) fn observe_body_event(dirty: &mut SearchTextDirty, event: &Event) {
    if event.path().is_empty() {
        dirty.mark_body_order();
        return;
    }
    let Some(mut current) = event_xml_target(event) else {
        dirty.mark_body_order();
        return;
    };
    for _ in 0..MAX_XML_PARENT_HOPS {
        let Some(parent) = xml_out_parent(&current) else {
            dirty.mark_body_order();
            return;
        };
        if matches!(xml_out_branch(&parent).id(), BranchID::Root(_)) {
            if let Some(key) = body_chunk_key_from_branch(xml_out_branch(&current)) {
                dirty.body_nodes.insert(key);
                return;
            }
            dirty.mark_body_order();
            return;
        }
        current = parent;
    }
    dirty.mark_body_order();
}

pub(crate) fn observe_label_event<T: ReadTxn>(dirty: &mut SearchTextDirty, txn: &T, event: &Event) {
    if event.path().is_empty() {
        dirty.mark_labels_order();
        return;
    }
    let Some(mut current) = event_xml_target(event) else {
        dirty.mark_labels_order();
        return;
    };
    for _ in 0..MAX_XML_PARENT_HOPS {
        if let XmlOut::Element(el) = &current
            && el.tag().as_ref() == LABEL_ELEMENT
            && let Some(Out::Any(Any::String(id))) = el.get_attribute(txn, LABEL_ID_ATTR)
            && !id.is_empty()
        {
            dirty.blocks.insert(id.to_string());
            return;
        }
        let Some(parent) = xml_out_parent(&current) else {
            break;
        };
        current = parent;
    }
    dirty.mark_labels_order();
}

struct SearchTextCollector {
    buf: String,
    limit: usize,
}

impl SearchTextCollector {
    fn new(limit: usize) -> Self {
        Self {
            buf: String::new(),
            limit,
        }
    }

    fn is_full(&self) -> bool {
        self.buf.len() >= self.limit
    }

    fn push_str(&mut self, raw: &str) {
        if self.is_full() {
            return;
        }
        let trimmed = raw.trim();
        if trimmed.is_empty() || looks_like_uuid(trimmed) || looks_like_hex_color(trimmed) {
            return;
        }
        let mut need_space = !self.buf.is_empty();
        let mut in_ws = false;
        for ch in trimmed.chars() {
            if ch.is_control() && !ch.is_whitespace() {
                continue;
            }
            if ch.is_whitespace() {
                in_ws = true;
                continue;
            }
            if need_space || in_ws {
                if self.buf.len() + 1 > self.limit {
                    return;
                }
                if !self.buf.is_empty() {
                    self.buf.push(' ');
                }
                need_space = false;
                in_ws = false;
            }
            let len = ch.len_utf8();
            if self.buf.len() + len > self.limit {
                return;
            }
            self.buf.push(ch);
        }
    }

    fn push_html_or_text(&mut self, raw: &str) {
        if self.is_full() {
            return;
        }
        if raw.contains('<') && raw.contains('>') {
            let stripped = strip_html_tags(raw);
            self.push_str(&stripped);
        } else {
            self.push_str(raw);
        }
    }

    fn push_field_str(&mut self, object: &serde_json::Map<String, Value>, key: &str) {
        if let Some(value) = object.get(key).and_then(Value::as_str) {
            self.push_str(value);
        }
    }

    fn finish(self) -> String {
        self.buf
    }
}

fn looks_like_uuid(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (index, &byte) in bytes.iter().enumerate() {
        let is_dash = matches!(index, 8 | 13 | 18 | 23);
        if is_dash {
            if byte != b'-' {
                return false;
            }
        } else if !byte.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn looks_like_hex_color(s: &str) -> bool {
    let Some(hex) = s.strip_prefix('#') else {
        return false;
    };
    matches!(hex.len(), 3 | 4 | 6 | 8) && hex.bytes().all(|b| b.is_ascii_hexdigit())
}

fn extract_html_attr<'a>(tag: &'a str, attr: &str) -> Option<&'a str> {
    let mut cursor = 0usize;
    while let Some(rel) = tag[cursor..].find(attr) {
        let start = cursor + rel;
        let boundary_ok = start == 0 || tag[..start].ends_with(|ch: char| ch.is_ascii_whitespace());
        let after_name = &tag[start + attr.len()..];
        if boundary_ok {
            let trimmed = after_name.trim_start();
            if let Some(after_eq) = trimmed.strip_prefix('=') {
                let value_part = after_eq.trim_start();
                let mut chars = value_part.chars();
                if let Some(quote @ ('"' | '\'')) = chars.next() {
                    let rest = &value_part[quote.len_utf8()..];
                    if let Some(end) = rest.find(quote) {
                        return Some(&rest[..end]);
                    }
                }
            }
        }
        cursor = start + attr.len();
    }
    None
}

fn strip_html_tags(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(lt) = rest.find('<') {
        out.push_str(&rest[..lt]);
        let after_lt = &rest[lt + 1..];
        let Some(gt) = after_lt.find('>') else {
            rest = "";
            break;
        };
        let tag = &after_lt[..gt];
        rest = &after_lt[gt + 1..];
        if !tag.trim_start().starts_with('/') {
            let marker = extract_html_attr(tag, "data-user-id")
                .and_then(format_mention_search_marker)
                .or_else(|| {
                    extract_html_attr(tag, "data-doc-ref").and_then(format_doc_search_marker_str)
                });
            if let Some(marker) = marker {
                if out.chars().last().is_some_and(char::is_alphanumeric) {
                    out.push(' ');
                }
                out.push_str(&marker);
                if !tag.trim_end().ends_with('/')
                    && let Some(next_lt) = rest.find('<')
                    && rest[next_lt..].starts_with("</")
                    && let Some(close_gt) = rest[next_lt..].find('>')
                {
                    rest = &rest[next_lt + close_gt + 1..];
                }
                if rest.chars().next().is_some_and(char::is_alphanumeric) {
                    out.push(' ');
                }
                continue;
            }
        }
        out.push(' ');
    }
    out.push_str(rest);
    decode_basic_entities(&out)
}

fn decode_basic_entities(text: &str) -> String {
    if !text.contains('&') {
        return text.to_owned();
    }
    text.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
}

fn collect_link_object(collector: &mut SearchTextCollector, link: &Value) {
    let Some(object) = link.as_object() else {
        return;
    };
    collector.push_field_str(object, "label");
    if let Some(preview) = object.get("preview").and_then(Value::as_object) {
        collector.push_field_str(preview, "title");
        collector.push_field_str(preview, "description");
        collector.push_field_str(preview, "site");
    }
    collector.push_field_str(object, "href");
}

fn collect_user_marker_value(collector: &mut SearchTextCollector, value: &Value) {
    if collector.is_full() {
        return;
    }
    match value {
        Value::String(raw) => {
            if let Some(marker) = format_mention_search_marker(raw) {
                collector.push_str(&marker);
            }
        }
        Value::Object(map) => {
            if let Some(raw) = map.get("$user").and_then(Value::as_str)
                && let Some(marker) = format_mention_search_marker(raw)
            {
                collector.push_str(&marker);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_user_marker_value(collector, item);
                if collector.is_full() {
                    break;
                }
            }
        }
        _ => {}
    }
}

fn collect_doc_marker_value(collector: &mut SearchTextCollector, value: &Value) {
    if collector.is_full() {
        return;
    }
    match value {
        Value::String(raw) => {
            if let Some(marker) = format_doc_search_marker_str(raw) {
                collector.push_str(&marker);
            }
        }
        Value::Object(map) => {
            if let Some(raw) = map.get("$ref").and_then(Value::as_str)
                && let Some(marker) = format_doc_search_marker_str(raw)
            {
                collector.push_str(&marker);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_doc_marker_value(collector, item);
                if collector.is_full() {
                    break;
                }
            }
        }
        _ => {}
    }
}

fn collect_json_value(collector: &mut SearchTextCollector, value: &Value, depth: usize) {
    if collector.is_full() || depth > MAX_JSON_DEPTH {
        return;
    }
    match value {
        Value::String(text) => collector.push_html_or_text(text),
        Value::Number(num) => collector.push_str(&num.to_string()),
        Value::Array(items) => {
            for item in items {
                collect_json_value(collector, item, depth + 1);
                if collector.is_full() {
                    break;
                }
            }
        }
        Value::Object(map) => {
            if let Some(kind) = map.get("type").and_then(Value::as_str)
                && let Some(inner) = map.get("value")
                && matches!(
                    kind,
                    "string"
                        | "enum"
                        | "url"
                        | "reference"
                        | "user"
                        | "integer"
                        | "float"
                        | "boolean"
                        | "date"
                        | "list"
                        | "dict"
                        | "coordinates"
                        | "color"
                )
            {
                match kind {
                    "boolean" | "color" | "coordinates" => return,
                    "user" => {
                        collect_user_marker_value(collector, inner);
                        return;
                    }
                    "reference" => {
                        collect_doc_marker_value(collector, inner);
                        return;
                    }
                    "list" => {
                        match map.get("item_type").and_then(Value::as_str) {
                            Some("user") => collect_user_marker_value(collector, inner),
                            Some("reference") => collect_doc_marker_value(collector, inner),
                            _ => collect_json_value(collector, inner, depth + 1),
                        }
                        return;
                    }
                    _ => {
                        collect_json_value(collector, inner, depth + 1);
                        return;
                    }
                }
            }
            if map.contains_key("$user") {
                collect_user_marker_value(collector, value);
                return;
            }
            if map.contains_key("$ref") {
                collect_doc_marker_value(collector, value);
                return;
            }
            if map.contains_key("href") || map.contains_key("preview") {
                collect_link_object(collector, value);
                return;
            }
            for (key, item) in map {
                if SKIPPED_JSON_KEYS.contains(&key.as_str()) {
                    continue;
                }
                collect_json_value(collector, item, depth + 1);
                if collector.is_full() {
                    break;
                }
            }
        }
        Value::Null | Value::Bool(_) => {}
    }
}

fn collect_block(collector: &mut SearchTextCollector, whole: &Value) {
    let Some(object) = whole.as_object() else {
        return;
    };
    let block_type = object
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    match block_type {
        "text" | "heading" => {
            if let Some(text) = object.get("value").and_then(Value::as_str) {
                collector.push_html_or_text(text);
            }
        }
        "entry" | "poll_option" => {
            if let Some(label) = object.get("label").and_then(Value::as_str) {
                collector.push_html_or_text(label);
            }
        }
        "column" => {
            collector.push_field_str(object, "name");
        }
        "row" => {
            for (key, value) in object {
                if SKIPPED_ROW_KEYS.contains(&key.as_str()) {
                    continue;
                }
                collect_json_value(collector, value, 0);
            }
        }
        "poll" => {
            if let Some(poll) = object.get("poll").and_then(Value::as_object) {
                collector.push_field_str(poll, "question");
            }
        }
        "comments" => {
            if let Some(comments) = object.get("comments").and_then(Value::as_object) {
                collector.push_field_str(comments, "title");
            }
        }
        "comment" => {
            if let Some(body) = object.get("body").and_then(Value::as_str) {
                collector.push_html_or_text(body);
            }
        }
        "canvas_object" => {
            collector.push_field_str(object, "title");
            collector.push_field_str(object, "text");
        }
        "map_object" => {
            collector.push_field_str(object, "name");
            collector.push_field_str(object, "title");
            collector.push_field_str(object, "text");
            collector.push_field_str(object, "description");
            collector.push_field_str(object, "label");
            collector.push_field_str(object, "notes");
        }
        "link" => {
            if let Some(link) = object.get("link") {
                collect_link_object(collector, link);
            }
        }
        "image" => {
            if let Some(image) = object.get("image").and_then(Value::as_object) {
                collector.push_field_str(image, "alt");
            }
        }
        "file" => {
            if let Some(file) = object.get("file").and_then(Value::as_object) {
                collector.push_field_str(file, "name");
            }
        }
        "math" => {
            if let Some(math) = object.get("math").and_then(Value::as_object) {
                collector.push_field_str(math, "latex");
            }
        }
        "embed" => {
            if let Some(embed) = object.get("embed").and_then(Value::as_object) {
                collector.push_field_str(embed, "title");
                collector.push_field_str(embed, "url");
            }
        }
        "recurring" => {
            if let Some(recurring) = object.get("recurring").and_then(Value::as_object) {
                collector.push_field_str(recurring, "title");
            }
        }
        "recurring_task" => {
            collector.push_field_str(object, "title");
        }
        "recurring_completion" => {}
        _ => {
            collector.push_field_str(object, "value");
            collector.push_field_str(object, "label");
            collector.push_field_str(object, "text");
            collector.push_field_str(object, "title");
            collector.push_field_str(object, "name");
        }
    }
}

fn body_child_chunk_key(node: &Out) -> Option<String> {
    match node {
        Out::YXmlElement(el) => {
            body_chunk_key_from_branch(AsRef::<yrs::branch::Branch>::as_ref(el))
        }
        Out::YXmlFragment(frag) => {
            body_chunk_key_from_branch(AsRef::<yrs::branch::Branch>::as_ref(frag))
        }
        Out::YXmlText(txt) => body_chunk_key_from_branch(AsRef::<yrs::branch::Branch>::as_ref(txt)),
        _ => None,
    }
}

fn collect_richtext_search_text(
    nodes: &[planrs_richtext::Node],
    collector: &mut SearchTextCollector,
) {
    fn walk(nodes: &[planrs_richtext::Node], depth: usize, out: &mut String) {
        if depth > 64 {
            return;
        }
        for node in nodes {
            match node {
                planrs_richtext::Node::Text(text) => {
                    for run in &text.runs {
                        if out.ends_with("]]")
                            && run.text.chars().next().is_some_and(char::is_alphanumeric)
                        {
                            out.push(' ');
                        }
                        out.push_str(&run.text);
                    }
                }
                planrs_richtext::Node::Element(element) => match element.name.as_str() {
                    "br" | "hr" => out.push(' '),
                    "mention" => {
                        if let Some(user) = element.attrs.get("user").and_then(|v| v.as_str())
                            && let Some(marker) = format_mention_search_marker(user)
                        {
                            if out.chars().last().is_some_and(char::is_alphanumeric) {
                                out.push(' ');
                            }
                            out.push_str(&marker);
                        } else if let Some(label) =
                            element.attrs.get("label").and_then(|v| v.as_str())
                            && !label.is_empty()
                        {
                            out.push('@');
                            out.push_str(label);
                        }
                    }
                    "ref" => {
                        if let Some(doc) = element.attrs.get("doc").and_then(|v| v.as_str())
                            && let Some(marker) = format_doc_search_marker_str(doc)
                        {
                            if out.chars().last().is_some_and(char::is_alphanumeric) {
                                out.push(' ');
                            }
                            out.push_str(&marker);
                        } else if let Some(label) =
                            element.attrs.get("label").and_then(|v| v.as_str())
                            && !label.is_empty()
                        {
                            out.push_str(label);
                        }
                    }
                    _ => {
                        let is_block = matches!(
                            element.name.as_str(),
                            "p" | "h" | "pre" | "ul" | "ol" | "li" | "quote"
                        );
                        if is_block && !out.is_empty() && !out.ends_with(char::is_whitespace) {
                            out.push(' ');
                        }
                        walk(&element.children, depth + 1, out);
                        if is_block && !out.is_empty() && !out.ends_with(char::is_whitespace) {
                            out.push(' ');
                        }
                    }
                },
            }
        }
    }
    let mut buf = String::new();
    walk(nodes, 0, &mut buf);
    collector.push_str(&buf);
}

fn label_search_text<T: ReadTxn>(txn: &T, label: &yrs::XmlElementRef) -> String {
    let mut collector = SearchTextCollector::new(MAX_SEARCH_CHUNK_BYTES);
    if let Some(doc) = label_doc(txn, label)
        && let Ok(nodes) = rich_text_bridge::read(
            txn,
            &rich_text_bridge::Unit::element(&doc),
            planrs_richtext::Embeds::Skip,
        )
    {
        collect_richtext_search_text(&nodes, &mut collector);
    }
    collector.finish()
}

fn root_search_labels<T: ReadTxn>(txn: &T) -> HashMap<String, String> {
    let mut labels = HashMap::new();
    for (id, label) in label_elements(txn) {
        if let std::collections::hash_map::Entry::Vacant(vacant) = labels.entry(id) {
            vacant.insert(label_search_text(txn, &label));
        }
    }
    labels
}

fn extract_body_child_text<T: ReadTxn>(txn: &T, node: &Out) -> String {
    let mut collector = SearchTextCollector::new(MAX_SEARCH_CHUNK_BYTES);
    match node {
        Out::YXmlElement(el) => {
            if let Ok(nodes) = rich_text_bridge::read(
                txn,
                &rich_text_bridge::Unit::element(el),
                planrs_richtext::Embeds::Skip,
            ) {
                collect_richtext_search_text(&nodes, &mut collector);
            }
        }
        Out::YXmlText(txt) => {
            use yrs::GetString as _;
            collector.push_str(&txt.get_string(txn));
        }
        Out::YXmlFragment(frag) => {
            if let Ok(nodes) = rich_text_bridge::read(
                txn,
                &rich_text_bridge::Unit::root(frag.clone()),
                planrs_richtext::Embeds::Skip,
            ) {
                collect_richtext_search_text(&nodes, &mut collector);
            }
        }
        _ => {}
    }
    collector.finish()
}

fn body_children_by_key<T: ReadTxn>(body: &XmlFragmentRef, txn: &T) -> Vec<(String, Out)> {
    let mut out = Vec::new();
    for child in rich_text_bridge::children_of(body, txn) {
        if let Some(key) = body_child_chunk_key(&child) {
            out.push((key, child));
        }
    }
    out
}

fn block_chunk_key(block_id: &str) -> String {
    format!("{BLOCK_CHUNK_PREFIX}{block_id}")
}

fn section_chunk_key(section: &str) -> String {
    format!("{SECTION_CHUNK_PREFIX}{section}")
}

fn apply_chunk_diff(
    cache: Option<&mut BTreeMap<String, String>>,
    delta: &mut SearchTextDelta,
    key: String,
    text: String,
) {
    if let Some(cached) = cache {
        if text.is_empty() {
            if cached.remove(&key).is_some() {
                delta.deletes.push(key);
            }
        } else if cached.get(&key).map(String::as_str) != Some(text.as_str()) {
            cached.insert(key.clone(), text.clone());
            delta.upserts.push((key, text));
        }
    } else if text.is_empty() {
        delta.deletes.push(key);
    } else {
        delta.upserts.push((key, text));
    }
}

impl CrdtDocument {
    fn fields_for_blocks<T: ReadTxn>(
        &self,
        txn: &T,
        target_ids: &HashSet<&str>,
    ) -> HashMap<String, Vec<(String, Any)>> {
        let mut fields: HashMap<String, Vec<(String, Any)>> = HashMap::new();
        if target_ids.is_empty() {
            return fields;
        }
        for (key, value) in self.fields.iter(txn) {
            let (Some((block_id, name)), Out::Any(val)) = (split_field_key(key), value) else {
                continue;
            };
            if !target_ids.contains(block_id) {
                continue;
            }
            fields
                .entry(block_id.to_owned())
                .or_default()
                .push((name.to_owned(), val));
        }
        fields
    }

    fn extract_props_chunk(&self) -> String {
        let mut collector = SearchTextCollector::new(MAX_SEARCH_CHUNK_BYTES);
        if let Ok(properties) = self.get_properties() {
            for (key, value) in &properties {
                if SKIPPED_PROPERTY_KEYS.contains(&key.as_str()) {
                    continue;
                }
                collect_json_value(&mut collector, value, 0);
                if collector.is_full() {
                    break;
                }
            }
        }
        collector.finish()
    }

    fn extract_single_block_text<T: ReadTxn>(
        &self,
        txn: &T,
        block_id: &str,
        shown_order: &HashSet<String>,
        fields_map: &HashMap<String, Vec<(String, Any)>>,
        labels_cache: Option<&HashMap<String, String>>,
    ) -> String {
        if !shown_order.contains(block_id) {
            return String::new();
        }
        let Some(Out::Any(record @ Any::Map(_))) = self.page_blocks.get(txn, block_id) else {
            return String::new();
        };
        if crate::holds_bigint(&record) {
            return String::new();
        }
        let Ok(block) = any_to_json(record) else {
            return String::new();
        };
        if page_block_id(&block) != Some(block_id) {
            return String::new();
        }
        let inline_label;
        let label = if let Some(labels) = labels_cache {
            labels.get(block_id)
        } else if block.get("type").and_then(Value::as_str) == Some("entry") {
            inline_label = label_element(txn, block_id).map(|el| label_search_text(txn, &el));
            inline_label.as_ref()
        } else {
            None
        };
        let whole = whole_block(&block, fields_map.get(block_id), label, None);
        let mut collector = SearchTextCollector::new(MAX_SEARCH_CHUNK_BYTES);
        collect_block(&mut collector, &whole);
        collector.finish()
    }

    #[must_use]
    pub fn extract_search_chunks(&self) -> BTreeMap<String, String> {
        let mut chunks = BTreeMap::new();
        let mut total_bytes = 0usize;
        let mut insert_bounded = |key: String, text: String| {
            if text.is_empty() || total_bytes >= MAX_SEARCH_TEXT_BYTES {
                return;
            }
            let remaining = MAX_SEARCH_TEXT_BYTES.saturating_sub(total_bytes);
            let bounded = if text.len() <= remaining {
                text
            } else {
                let mut end = remaining;
                while end > 0 && !text.is_char_boundary(end) {
                    end -= 1;
                }
                text[..end].trim_end().to_owned()
            };
            if bounded.is_empty() {
                return;
            }
            total_bytes = total_bytes.saturating_add(bounded.len());
            chunks.insert(key, bounded);
        };

        {
            let txn = self.doc.transact();
            if let Some(body) = txn.get_xml_fragment(BODY_ROOT) {
                for (key, child) in body_children_by_key(&body, &txn) {
                    let text = extract_body_child_text(&txn, &child);
                    insert_bounded(key, text);
                }
            }

            let shown = self.shown_blocks(&txn);
            let fields = self.stored_fields(&txn);
            let labels = root_search_labels(&txn);
            for (_, block) in &shown.blocks {
                let Some(id) = page_block_id(block) else {
                    continue;
                };
                let whole =
                    whole_block(block, fields.get(id), labels.get(id), shown.parents.get(id));
                let mut collector = SearchTextCollector::new(MAX_SEARCH_CHUNK_BYTES);
                collect_block(&mut collector, &whole);
                insert_bounded(block_chunk_key(id), collector.finish());
            }

            for (name, value) in self.sections.iter(&txn) {
                if name == PROPERTIES_SECTION {
                    continue;
                }
                if let Out::Any(any) = value
                    && let Ok(json) = any_to_json(any)
                {
                    let mut collector = SearchTextCollector::new(MAX_SEARCH_CHUNK_BYTES);
                    collect_json_value(&mut collector, &json, 0);
                    insert_bounded(section_chunk_key(name), collector.finish());
                }
            }
        }

        let props = self.extract_props_chunk();
        insert_bounded(PROPS_CHUNK_KEY.to_owned(), props);

        *lock(&self.search_chunks) = Some(chunks.clone());
        lock(&self.search_dirty).clear();
        chunks
    }

    #[must_use]
    pub fn extract_search_text(&self) -> String {
        let chunks = self.extract_search_chunks();
        let mut out = String::new();
        for text in chunks.values() {
            if !out.is_empty() {
                out.push(' ');
            }
            out.push_str(text);
        }
        out
    }

    #[must_use]
    pub fn take_search_text_update(&self) -> Option<SearchTextUpdate> {
        let mut dirty = std::mem::take(&mut *lock(&self.search_dirty));
        if !dirty.any() {
            return None;
        }
        if dirty.has(DIRTY_FULL) {
            return Some(SearchTextUpdate::Replace(self.extract_search_chunks()));
        }

        let mut cache_guard = lock(&self.search_chunks);
        let needs_structural_diff =
            dirty.has(DIRTY_BLOCK_ORDER | DIRTY_BODY_ORDER | DIRTY_LABELS_ORDER);
        if needs_structural_diff && cache_guard.is_none() {
            drop(cache_guard);
            return Some(SearchTextUpdate::Replace(self.extract_search_chunks()));
        }

        let mut delta = SearchTextDelta::default();
        {
            let txn = self.doc.transact();

            if dirty.has(DIRTY_BODY_ORDER) || !dirty.body_nodes.is_empty() {
                if let Some(body) = txn.get_xml_fragment(BODY_ROOT) {
                    let children = body_children_by_key(&body, &txn);
                    let current_keys: HashSet<String> =
                        children.iter().map(|(key, _)| key.clone()).collect();
                    if dirty.has(DIRTY_BODY_ORDER)
                        && let Some(cached) = cache_guard.as_mut()
                    {
                        let removed: Vec<String> = cached
                            .keys()
                            .filter(|key| {
                                key.starts_with(BODY_CHUNK_PREFIX) && !current_keys.contains(*key)
                            })
                            .cloned()
                            .collect();
                        for key in removed {
                            cached.remove(&key);
                            delta.deletes.push(key);
                        }
                        for key in &current_keys {
                            if !cached.contains_key(key) {
                                dirty.body_nodes.insert(key.clone());
                            }
                        }
                    }
                    if !dirty.body_nodes.is_empty() {
                        let by_key: HashMap<&str, &Out> = children
                            .iter()
                            .map(|(key, node)| (key.as_str(), node))
                            .collect();
                        for key in &dirty.body_nodes {
                            let text = by_key.get(key.as_str()).map_or_else(String::new, |node| {
                                extract_body_child_text(&txn, node)
                            });
                            apply_chunk_diff(cache_guard.as_mut(), &mut delta, key.clone(), text);
                        }
                    }
                } else {
                    for key in &dirty.body_nodes {
                        apply_chunk_diff(
                            cache_guard.as_mut(),
                            &mut delta,
                            key.clone(),
                            String::new(),
                        );
                    }
                }
            }

            if dirty.has(DIRTY_BLOCK_ORDER | DIRTY_LABELS_ORDER) || !dirty.blocks.is_empty() {
                let shown_order: HashSet<String> = self
                    .stored_block_order(&txn)
                    .into_iter()
                    .filter(|id| !id.is_empty())
                    .collect();

                if dirty.has(DIRTY_BLOCK_ORDER)
                    && let Some(cached) = cache_guard.as_mut()
                {
                    let removed: Vec<String> = cached
                        .keys()
                        .filter_map(|key| {
                            let id = key.strip_prefix(BLOCK_CHUNK_PREFIX)?;
                            (!shown_order.contains(id)).then(|| key.clone())
                        })
                        .collect();
                    for key in removed {
                        cached.remove(&key);
                        delta.deletes.push(key);
                    }
                    for id in &shown_order {
                        if !cached.contains_key(&block_chunk_key(id)) {
                            dirty.blocks.insert(id.clone());
                        }
                    }
                }

                let labels_cache = if dirty.has(DIRTY_LABELS_ORDER) {
                    let labels = root_search_labels(&txn);
                    for id in labels.keys() {
                        if shown_order.contains(id) {
                            dirty.blocks.insert(id.clone());
                        }
                    }
                    if let Some(cached) = cache_guard.as_ref() {
                        for key in cached.keys() {
                            if let Some(id) = key.strip_prefix(BLOCK_CHUNK_PREFIX)
                                && shown_order.contains(id)
                                && self.shown_block_type(&txn, id).as_deref() == Some("entry")
                            {
                                dirty.blocks.insert(id.to_owned());
                            }
                        }
                    }
                    Some(labels)
                } else {
                    None
                };

                if !dirty.blocks.is_empty() {
                    let target_ids: HashSet<&str> = dirty
                        .blocks
                        .iter()
                        .map(String::as_str)
                        .filter(|id| shown_order.contains(*id))
                        .collect();
                    let fields_map = self.fields_for_blocks(&txn, &target_ids);
                    for block_id in &dirty.blocks {
                        let text = self.extract_single_block_text(
                            &txn,
                            block_id,
                            &shown_order,
                            &fields_map,
                            labels_cache.as_ref(),
                        );
                        apply_chunk_diff(
                            cache_guard.as_mut(),
                            &mut delta,
                            block_chunk_key(block_id),
                            text,
                        );
                    }
                }
            }

            if !dirty.sections.is_empty() {
                for name in &dirty.sections {
                    if name == PROPERTIES_SECTION {
                        continue;
                    }
                    let text = match self.sections.get(&txn, name) {
                        Some(Out::Any(any)) => any_to_json(any).map_or_else(
                            |_| String::new(),
                            |json| {
                                let mut collector =
                                    SearchTextCollector::new(MAX_SEARCH_CHUNK_BYTES);
                                collect_json_value(&mut collector, &json, 0);
                                collector.finish()
                            },
                        ),
                        _ => String::new(),
                    };
                    apply_chunk_diff(
                        cache_guard.as_mut(),
                        &mut delta,
                        section_chunk_key(name),
                        text,
                    );
                }
            }
        }

        if dirty.has(DIRTY_PROPS) {
            let text = self.extract_props_chunk();
            apply_chunk_diff(
                cache_guard.as_mut(),
                &mut delta,
                PROPS_CHUNK_KEY.to_owned(),
                text,
            );
        }

        if delta.is_empty() {
            None
        } else {
            Some(SearchTextUpdate::Patch(delta))
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use yrs::{Transact, XmlElementPrelim, XmlFragment, XmlTextPrelim};

    use super::*;

    #[test]
    fn extracts_rich_body_blocks_comments_and_custom_properties() {
        let mut doc = CrdtDocument::new();
        doc.set_property("title", &json!("Quarterly Roadmap"))
            .unwrap();
        doc.set_property("Status", &json!({ "type": "enum", "value": "In Review" }))
            .unwrap();
        doc.set_property(
            "Owner",
            &json!({ "type": "user", "value": "0190a000-0000-7000-8000-000000000001" }),
        )
        .unwrap();

        {
            let body = doc.doc.get_or_insert_xml_fragment(BODY_ROOT);
            let mut txn = doc.doc.transact_mut();
            let p = body.insert(&mut txn, 0, XmlElementPrelim::empty("paragraph"));
            p.insert(
                &mut txn,
                0,
                XmlTextPrelim::new("Migrate Postgres trigram index for fuzzy search."),
            );
        }

        doc.add_block(
            &json!({
                "id": "b-heading",
                "type": "heading",
                "level": 2,
                "value": "Architecture Goals"
            }),
            None,
            None,
        )
        .unwrap();

        doc.add_block(
            &json!({
                "id": "b-entry",
                "type": "entry",
                "checked": false,
                "label": "Verify offline cache pruning"
            }),
            None,
            None,
        )
        .unwrap();

        doc.add_block(
            &json!({
                "id": "b-comment",
                "type": "comment",
                "body": "<p>Looks <strong>solid</strong> &amp; fast!</p>"
            }),
            None,
            None,
        )
        .unwrap();

        doc.add_block(
            &json!({
                "id": "b-link",
                "type": "link",
                "link": {
                    "href": "https://example.com/specs",
                    "label": "Architecture Spec Alias",
                    "preview": {
                        "title": "RFC Spec",
                        "description": "Search indexing notes"
                    }
                }
            }),
            None,
            None,
        )
        .unwrap();

        let text = doc.extract_search_text();
        assert!(text.contains("Migrate Postgres trigram index for fuzzy search."));
        assert!(text.contains("Architecture Goals"));
        assert!(text.contains("Verify offline cache pruning"));
        assert!(text.contains("Looks solid & fast!"));
        assert!(text.contains("Architecture Spec Alias"));
        assert!(text.contains("RFC Spec"));
        assert!(text.contains("Search indexing notes"));
        assert!(text.contains("In Review"));
        assert!(!text.contains("Quarterly Roadmap"));
        assert!(!text.contains("0190a000-0000-7000-8000-000000000001"));
    }

    #[test]
    fn partial_reindex_emits_only_affected_blocks_and_skips_non_text_edits() {
        let mut doc = CrdtDocument::new();
        doc.add_block(
            &json!({
                "id": "b1",
                "type": "entry",
                "checked": false,
                "label": "First task"
            }),
            None,
            None,
        )
        .unwrap();
        doc.add_block(
            &json!({
                "id": "b2",
                "type": "entry",
                "checked": false,
                "label": "Second task"
            }),
            None,
            None,
        )
        .unwrap();

        let initial = doc.extract_search_chunks();
        assert_eq!(
            initial.get("block:b1").map(String::as_str),
            Some("First task")
        );
        assert_eq!(
            initial.get("block:b2").map(String::as_str),
            Some("Second task")
        );
        assert_eq!(doc.take_search_text_update(), None);

        doc.set_block_fields("b1", &json!({ "checked": true }))
            .unwrap();
        assert_eq!(doc.take_search_text_update(), None);

        doc.set_block_fields("b2", &json!({ "label": "Second task revised" }))
            .unwrap();
        assert_eq!(
            doc.take_search_text_update(),
            Some(SearchTextUpdate::Patch(SearchTextDelta {
                upserts: vec![("block:b2".to_owned(), "Second task revised".to_owned())],
                deletes: Vec::new(),
            }))
        );

        doc.move_blocks(&["b2".to_owned()], None, Some("b1"))
            .unwrap();
        assert_eq!(doc.take_search_text_update(), None);

        doc.remove_block("b1").unwrap();
        assert_eq!(
            doc.take_search_text_update(),
            Some(SearchTextUpdate::Patch(SearchTextDelta {
                upserts: Vec::new(),
                deletes: vec!["block:b1".to_owned()],
            }))
        );
    }

    #[test]
    fn partial_reindex_tracks_individual_body_paragraphs() {
        let doc = CrdtDocument::new();
        let (p1, p2) = {
            let body = doc.doc.get_or_insert_xml_fragment(BODY_ROOT);
            let mut txn = doc.doc.transact_mut();
            let p1 = body.insert(&mut txn, 0, XmlElementPrelim::empty("paragraph"));
            p1.insert(&mut txn, 0, XmlTextPrelim::new("Alpha paragraph"));
            let p2 = body.insert(&mut txn, 1, XmlElementPrelim::empty("paragraph"));
            p2.insert(&mut txn, 0, XmlTextPrelim::new("Beta paragraph"));
            (p1, p2)
        };
        let chunks = doc.extract_search_chunks();
        assert_eq!(chunks.len(), 2);
        let p2_key = body_chunk_key_from_branch(AsRef::<yrs::branch::Branch>::as_ref(&p2)).unwrap();
        let _ = p1;

        {
            let mut txn = doc.doc.transact_mut();
            if let Some(XmlOut::Text(txt)) = p2.get(&txn, 0) {
                use yrs::Text as _;
                txt.push(&mut txn, " updated");
            }
        }
        assert_eq!(
            doc.take_search_text_update(),
            Some(SearchTextUpdate::Patch(SearchTextDelta {
                upserts: vec![(p2_key, "Beta paragraph updated".to_owned())],
                deletes: Vec::new(),
            }))
        );
    }

    #[test]
    fn emits_immutable_markers_for_mentions_groups_doc_refs_and_properties() {
        let mut doc = CrdtDocument::new();
        let alice = "0190a000-0000-7000-8000-000000000001";
        let target_doc = "0190b000-0000-7000-8000-000000000002";

        doc.set_property(
            "Owner",
            &json!({ "type": "user", "value": { "$user": alice } }),
        )
        .unwrap();
        doc.set_property(
            "Spec",
            &json!({ "type": "reference", "value": { "$ref": target_doc } }),
        )
        .unwrap();

        doc.add_block(
            &json!({
                "id": "b-comment",
                "type": "comment",
                "body": format!(
                    r#"<p>Replying to <span data-user-id="{alice}" data-user-label="" class="user-mention">@</span> and <span data-user-id="group:all" class="user-mention group-mention">@all</span> about <span data-doc-ref="{target_doc}" data-doc-property="title" class="document-reference">Old Title</span>.</p>"#
                )
            }),
            None,
            None,
        )
        .unwrap();

        let chunks = doc.extract_search_chunks();
        let comment = chunks.get("block:b-comment").unwrap();
        assert_eq!(
            comment,
            "Replying to [[@u:0190a000000070008000000000000001]] and [[@g:member]] about [[#d:0190b000000070008000000000000002]]."
        );
        let props = chunks.get("__props__").unwrap();
        assert!(props.contains("[[@u:0190a000000070008000000000000001]]"));
        assert!(props.contains("[[#d:0190b000000070008000000000000002]]"));
    }
}
