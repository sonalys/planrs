use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use serde_json::Value;
use yrs::{Any, Array, Map, Out, ReadTxn, Transact, Xml, XmlFragment};

use crate::blocks::{FIELD_KEY_SEPARATOR, field_key, split_field_key};
use crate::labels::{label_elements, label_plain_text};
use crate::search_text::body_chunk_key_from_branch;
use crate::{
    BODY_ROOT, CrdtDocument, MENTION_NODE, MENTION_USER_ATTR, holds_bigint, rich_text_bridge,
};

const USER_VALUE_KEY: &str = "$user";
const GROUP_MENTION_PREFIX: &str = "group:";
const MAX_EXCERPT_CHARS: usize = 200;
const MAX_SEEN_KEYS: usize = 4096;
#[cfg(feature = "server")]
const MAX_DIRTY_FIELD_BLOCKS: usize = 64;

#[cfg(feature = "server")]
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct NotificationDirty {
    bits: u8,
    field_blocks: HashSet<String>,
}

#[cfg(feature = "server")]
impl NotificationDirty {
    pub(crate) const BODY: u8 = 1 << 0;
    pub(crate) const LABELS: u8 = 1 << 1;
    pub(crate) const COMMENTS: u8 = 1 << 2;
    pub(crate) const FIELDS_ALL: u8 = 1 << 3;
    pub(crate) const PROPERTIES: u8 = 1 << 4;
    const ALL: u8 =
        Self::BODY | Self::LABELS | Self::COMMENTS | Self::FIELDS_ALL | Self::PROPERTIES;

    pub(crate) fn mark(&mut self, bit: u8) {
        self.bits |= bit;
        if self.bits & Self::FIELDS_ALL != 0 {
            self.field_blocks.clear();
        }
    }

    pub(crate) fn mark_all(&mut self) {
        self.bits = Self::ALL;
        self.field_blocks.clear();
    }

    pub(crate) fn mark_field_block(&mut self, block_id: &str) {
        if self.bits & Self::FIELDS_ALL != 0 {
            return;
        }
        if self.field_blocks.len() >= MAX_DIRTY_FIELD_BLOCKS {
            self.mark(Self::FIELDS_ALL);
            return;
        }
        self.field_blocks.insert(block_id.to_owned());
    }

    pub(crate) fn clear(&mut self) {
        self.bits = 0;
        self.field_blocks.clear();
    }

    #[must_use]
    pub fn any_dirty(&self) -> bool {
        self.bits != 0 || !self.field_blocks.is_empty()
    }

    #[must_use]
    pub fn affects(&self, snapshot: &NotificationSnapshot) -> bool {
        if self.bits != 0 {
            return true;
        }
        if self.field_blocks.is_empty() {
            return false;
        }
        snapshot.mentions.values().any(|mention| {
            mention.source_key.starts_with("field:")
                && mention
                    .block_id
                    .as_deref()
                    .is_some_and(|block_id| self.field_blocks.contains(block_id))
        })
    }

    fn needs_fields(&self, snapshot: &NotificationSnapshot) -> bool {
        if self.bits & Self::FIELDS_ALL != 0 {
            return true;
        }
        if self.field_blocks.is_empty() {
            return false;
        }
        snapshot.mentions.values().any(|mention| {
            mention.source_key.starts_with("field:")
                && mention
                    .block_id
                    .as_deref()
                    .is_some_and(|block_id| self.field_blocks.contains(block_id))
        })
    }
}

fn is_valid_group_mention(id: &str) -> bool {
    id.strip_prefix(GROUP_MENTION_PREFIX).is_some_and(|name| {
        !name.is_empty()
            && name.len() <= 64
            && name
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
    })
}

fn extract_comment_group_mention_ids(html: &str) -> Vec<String> {
    const ATTR: &str = "data-user-id=";
    if !html.contains(ATTR) || !html.contains(GROUP_MENTION_PREFIX) {
        return Vec::new();
    }
    let mut ids = BTreeSet::new();
    let mut rest = html;
    while let Some(pos) = rest.find(ATTR) {
        let after = &rest[pos + ATTR.len()..];
        let Some(quote) = after.as_bytes().first().copied() else {
            break;
        };
        if quote != b'"' && quote != b'\'' {
            rest = after;
            continue;
        }
        let value_rest = &after[1..];
        let Some(end) = value_rest.find(char::from(quote)) else {
            break;
        };
        let candidate = value_rest[..end].trim();
        if is_valid_group_mention(candidate) {
            ids.insert(candidate.to_owned());
        }
        rest = &value_rest[end + 1..];
    }
    ids.into_iter().collect()
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MentionTarget {
    pub user_id: String,
    pub source_key: String,
    pub content_key: String,
    pub block_id: Option<String>,
    pub property: Option<String>,
    pub excerpt: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CommentSnapshot {
    pub id: String,
    pub parent_block_id: String,
    pub author: String,
    pub created_at: String,
    pub body_plain: String,
    pub reply_to: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct NotificationSnapshot {
    pub mentions: BTreeMap<(String, String), MentionTarget>,
    pub comments: BTreeMap<String, CommentSnapshot>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DetectedDocumentNotification {
    Mention {
        recipient_id: String,
        block_id: Option<String>,
        property: Option<String>,
        excerpt: String,
        dedup_key: String,
    },
    CommentReply {
        recipient_id: String,
        comment_id: String,
        root_comment_id: String,
        excerpt: String,
        dedup_key: String,
    },
}

impl DetectedDocumentNotification {
    #[must_use]
    pub fn dedup_key(&self) -> &str {
        match self {
            Self::Mention { dedup_key, .. } | Self::CommentReply { dedup_key, .. } => dedup_key,
        }
    }
}

fn fnv1a64(parts: &[&str]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for part in parts {
        for &byte in part.as_bytes() {
            hash ^= u64::from(byte);
            hash = hash.wrapping_mul(0x0100_0000_01b3);
        }
        hash ^= 0xff;
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

fn comment_content_key(author: &str, created_at: &str, body_plain: &str) -> String {
    format!(
        "comment:{:016x}",
        fnv1a64(&[author, created_at, body_plain])
    )
}

fn reply_dedup_key(
    comment: &CommentSnapshot,
    root: Option<&CommentSnapshot>,
    recipient_id: &str,
) -> String {
    let root_author = root.map_or("", |item| item.author.as_str());
    let root_created = root.map_or("", |item| item.created_at.as_str());
    format!(
        "reply:comment:{:016x}:{recipient_id}",
        fnv1a64(&[
            &comment.author,
            &comment.created_at,
            root_author,
            root_created,
            &comment.body_plain,
        ])
    )
}

fn mention_dedup_key(document_id: &str, mention: &MentionTarget) -> String {
    if mention.content_key.starts_with("comment:") {
        format!("mention:{}:{}", mention.content_key, mention.user_id)
    } else {
        format!(
            "mention:{document_id}:{}:{}",
            mention.content_key, mention.user_id
        )
    }
}

fn truncate_excerpt(text: &str) -> String {
    let mut out = String::new();
    let mut prev_ws = true;
    let mut count = 0usize;
    for ch in text.chars() {
        if ch.is_control() && !ch.is_whitespace() {
            continue;
        }
        if ch.is_whitespace() {
            if !prev_ws && count < MAX_EXCERPT_CHARS {
                out.push(' ');
                count += 1;
            }
            prev_ws = true;
            continue;
        }
        if count >= MAX_EXCERPT_CHARS {
            break;
        }
        out.push(ch);
        count += 1;
        prev_ws = false;
    }
    out.trim_end().to_owned()
}

fn extract_attr_value<'a>(tag: &'a str, attr: &str) -> Option<&'a str> {
    let mut rest = tag;
    while let Some(pos) = rest.find(attr) {
        let after = &rest[pos + attr.len()..];
        let trimmed = after.trim_start();
        if let Some(after_eq) = trimmed.strip_prefix('=') {
            let val_start = after_eq.trim_start();
            let quote = val_start.chars().next()?;
            if quote == '"' || quote == '\'' {
                let inner = &val_start[quote.len_utf8()..];
                let end = inner.find(quote)?;
                return Some(&inner[..end]);
            }
        }
        rest = after;
    }
    None
}

fn collect_richtext_excerpt(nodes: &[planrs_richtext::Node], out: &mut String) {
    for node in nodes {
        match node {
            planrs_richtext::Node::Text(text) => {
                for run in &text.runs {
                    out.push_str(&run.text);
                }
            }
            planrs_richtext::Node::Element(el) => match el.name.as_str() {
                "br" => out.push(' '),
                "mention" => {
                    let label = el
                        .attrs
                        .get("label")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim();
                    if label.is_empty() {
                        if let Some(user_id) = el
                            .attrs
                            .get(MENTION_USER_ATTR)
                            .and_then(Value::as_str)
                            .filter(|value| !value.is_empty())
                        {
                            if let Some(group_name) = user_id.strip_prefix(GROUP_MENTION_PREFIX)
                                && !group_name.is_empty()
                            {
                                out.push('@');
                                out.push_str(group_name);
                            } else {
                                out.push_str("@[user:");
                                out.push_str(user_id);
                                out.push(']');
                            }
                        } else {
                            out.push('@');
                        }
                    } else {
                        out.push('@');
                        out.push_str(label);
                    }
                }
                "ref" => {
                    if let Some(label) = el.attrs.get("label").and_then(Value::as_str) {
                        out.push_str(label);
                    }
                }
                _ => {
                    if !out.is_empty() && !out.ends_with(char::is_whitespace) {
                        out.push(' ');
                    }
                    collect_richtext_excerpt(&el.children, out);
                }
            },
        }
    }
}

fn richtext_excerpt(nodes: &[planrs_richtext::Node]) -> String {
    let mut out = String::new();
    collect_richtext_excerpt(nodes, &mut out);
    truncate_excerpt(&out)
}

fn strip_html_plain(html: &str) -> String {
    let mut plain = String::with_capacity(html.len());
    let mut rest = html;
    while let Some(lt) = rest.find('<') {
        plain.push_str(&rest[..lt]);
        let after_lt = &rest[lt + 1..];
        let Some(gt) = after_lt.find('>') else {
            rest = "";
            break;
        };
        let tag = &after_lt[..gt];
        rest = &after_lt[gt + 1..];
        if !tag.trim_start().starts_with('/')
            && let Some(user_id) = extract_attr_value(tag, "data-user-id")
            && !user_id.is_empty()
            && let Some(close_lt) = rest.find("</")
            && let Some(close_gt) = rest[close_lt..].find('>')
        {
            let inner = rest[..close_lt].trim();
            if inner.is_empty() || inner == "@" {
                if !plain.is_empty() && !plain.ends_with(char::is_whitespace) {
                    plain.push(' ');
                }
                if let Some(group_name) = user_id.strip_prefix(GROUP_MENTION_PREFIX)
                    && !group_name.is_empty()
                {
                    plain.push('@');
                    plain.push_str(group_name);
                } else {
                    plain.push_str("@[user:");
                    plain.push_str(user_id);
                    plain.push(']');
                }
                rest = &rest[close_lt + close_gt + 1..];
                continue;
            }
        }
        plain.push(' ');
    }
    plain.push_str(rest);
    let decoded = plain
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'");
    truncate_excerpt(&decoded)
}

pub(crate) fn any_has_user(value: &Any) -> bool {
    if !matches!(value, Any::Map(_) | Any::Array(_)) {
        return false;
    }
    let mut pending = vec![value];
    while let Some(current) = pending.pop() {
        match current {
            Any::Map(entries) => {
                if let Some(Any::String(id)) = entries.get(USER_VALUE_KEY)
                    && !id.is_empty()
                {
                    return true;
                }
                for item in entries.values() {
                    if matches!(item, Any::Map(_) | Any::Array(_)) {
                        pending.push(item);
                    }
                }
            }
            Any::Array(items) => {
                for item in items.iter() {
                    if matches!(item, Any::Map(_) | Any::Array(_)) {
                        pending.push(item);
                    }
                }
            }
            _ => {}
        }
    }
    false
}

fn collect_users_from_any(value: &Any, out: &mut Vec<String>) {
    if !matches!(value, Any::Map(_) | Any::Array(_)) {
        return;
    }
    let mut pending = vec![value];
    while let Some(current) = pending.pop() {
        match current {
            Any::Map(entries) => {
                if let Some(Any::String(id)) = entries.get(USER_VALUE_KEY)
                    && !id.is_empty()
                {
                    out.push(id.to_string());
                }
                for item in entries.values() {
                    if matches!(item, Any::Map(_) | Any::Array(_)) {
                        pending.push(item);
                    }
                }
            }
            Any::Array(items) => {
                for item in items.iter() {
                    if matches!(item, Any::Map(_) | Any::Array(_)) {
                        pending.push(item);
                    }
                }
            }
            _ => {}
        }
    }
}

fn collect_users_from_json(value: &Value, out: &mut Vec<String>) {
    if !matches!(value, Value::Object(_) | Value::Array(_)) {
        return;
    }
    let mut pending = vec![value];
    while let Some(current) = pending.pop() {
        match current {
            Value::Object(entries) => {
                if let Some(Value::String(id)) = entries.get(USER_VALUE_KEY)
                    && !id.is_empty()
                {
                    out.push(id.clone());
                }
                for item in entries.values() {
                    if matches!(item, Value::Object(_) | Value::Array(_)) {
                        pending.push(item);
                    }
                }
            }
            Value::Array(items) => {
                for item in items {
                    if matches!(item, Value::Object(_) | Value::Array(_)) {
                        pending.push(item);
                    }
                }
            }
            _ => {}
        }
    }
}

fn thread_participants(
    comments: &BTreeMap<String, CommentSnapshot>,
) -> HashMap<&str, BTreeSet<&str>> {
    let mut by_root: HashMap<&str, BTreeSet<&str>> = HashMap::new();
    for comment in comments.values() {
        let Some(root_id) = comment.reply_to.as_deref() else {
            continue;
        };
        let participants = by_root.entry(root_id).or_default();
        participants.insert(comment.author.as_str());
        if let Some(root) = comments.get(root_id) {
            participants.insert(root.author.as_str());
        }
    }
    by_root
}

impl CrdtDocument {
    fn scan_body_mentions<T: ReadTxn>(txn: &T, snapshot: &mut NotificationSnapshot) {
        let Some(body) = txn.get_xml_fragment(BODY_ROOT) else {
            return;
        };
        for (idx, child) in rich_text_bridge::children_of(&body, txn)
            .into_iter()
            .enumerate()
        {
            let Out::YXmlElement(el) = child else {
                continue;
            };
            let mut found_users = Vec::new();
            if el.tag().as_ref() == MENTION_NODE
                && let Some(Out::Any(Any::String(id))) = el.get_attribute(txn, MENTION_USER_ATTR)
                && !id.is_empty()
            {
                found_users.push(id.to_string());
            }
            for node in el.successors(txn) {
                let yrs::XmlOut::Element(desc) = node else {
                    continue;
                };
                if desc.tag().as_ref() != MENTION_NODE {
                    continue;
                }
                if let Some(Out::Any(Any::String(id))) = desc.get_attribute(txn, MENTION_USER_ATTR)
                    && !id.is_empty()
                {
                    found_users.push(id.to_string());
                }
            }
            if !found_users.is_empty() {
                let chunk_key =
                    body_chunk_key_from_branch(el.as_ref()).unwrap_or_else(|| format!("b:{idx}"));
                let excerpt = rich_text_bridge::read(
                    txn,
                    &rich_text_bridge::Unit::element(&el),
                    planrs_richtext::Embeds::Skip,
                )
                .map_or_default(|nodes| richtext_excerpt(&nodes));
                let source_key = format!("body:{chunk_key}");
                let content_key = format!("text:{:016x}", fnv1a64(&[&excerpt]));
                for user_id in found_users {
                    snapshot
                        .mentions
                        .entry((user_id.clone(), source_key.clone()))
                        .or_insert_with(|| MentionTarget {
                            user_id,
                            source_key: source_key.clone(),
                            content_key: content_key.clone(),
                            block_id: None,
                            property: None,
                            excerpt: excerpt.clone(),
                        });
                }
            }
        }
    }

    fn scan_label_mentions<T: ReadTxn>(txn: &T, snapshot: &mut NotificationSnapshot) {
        for (entry_id, label_el) in label_elements(txn) {
            let mut found_users = Vec::new();
            for node in label_el.successors(txn) {
                let yrs::XmlOut::Element(desc) = node else {
                    continue;
                };
                if desc.tag().as_ref() != MENTION_NODE {
                    continue;
                }
                if let Some(Out::Any(Any::String(id))) = desc.get_attribute(txn, MENTION_USER_ATTR)
                    && !id.is_empty()
                {
                    found_users.push(id.to_string());
                }
            }
            if !found_users.is_empty() {
                let excerpt = rich_text_bridge::read(
                    txn,
                    &rich_text_bridge::Unit::element(&label_el),
                    planrs_richtext::Embeds::Skip,
                )
                .map_or_else(
                    |_| truncate_excerpt(&label_plain_text(txn, &label_el)),
                    |nodes| richtext_excerpt(&nodes),
                );
                let source_key = format!("label:{entry_id}");
                let content_key = format!("text:{:016x}", fnv1a64(&[&excerpt]));
                for user_id in found_users {
                    snapshot
                        .mentions
                        .entry((user_id.clone(), source_key.clone()))
                        .or_insert_with(|| MentionTarget {
                            user_id,
                            source_key: source_key.clone(),
                            content_key: content_key.clone(),
                            block_id: Some(entry_id.clone()),
                            property: None,
                            excerpt: excerpt.clone(),
                        });
                }
            }
        }
    }

    fn scan_comments<T: ReadTxn>(&self, txn: &T, snapshot: &mut NotificationSnapshot) {
        let mut has_comments_container = false;
        let mut has_comment = false;
        for (_, stored) in self.page_blocks.iter(txn) {
            match Self::stored_block_type(&stored) {
                "comments" => has_comments_container = true,
                "comment" => has_comment = true,
                _ => {}
            }
            if has_comments_container && has_comment {
                break;
            }
        }
        if !has_comments_container || !has_comment {
            return;
        }

        let mut seen = HashSet::new();
        let mut shown_ids: Vec<String> = Vec::new();
        let mut comments_containers: Vec<String> = Vec::new();
        let mut comment_ids: Vec<String> = Vec::new();
        for value in self.page_block_order.iter(txn) {
            let Out::Any(Any::String(id)) = value else {
                continue;
            };
            if id.is_empty() || !seen.insert(id.clone()) {
                continue;
            }
            let Some(Out::Any(record)) = self.page_blocks.get(txn, &id) else {
                continue;
            };
            let Any::Map(entries) = &record else {
                continue;
            };
            if !matches!(entries.get("id"), Some(Any::String(stored)) if stored.as_ref() == id.as_ref())
            {
                continue;
            }
            if holds_bigint(&record) {
                continue;
            }
            let id_owned = id.to_string();
            match entries.get("type") {
                Some(Any::String(kind)) if kind.as_ref() == "comments" => {
                    comments_containers.push(id_owned.clone());
                }
                Some(Any::String(kind))
                    if kind.as_ref() == "comment" && !id.contains(FIELD_KEY_SEPARATOR) =>
                {
                    comment_ids.push(id_owned.clone());
                }
                _ => {}
            }
            shown_ids.push(id_owned);
        }
        if comments_containers.is_empty() || comment_ids.is_empty() {
            return;
        }

        let shown_refs: HashSet<&str> = shown_ids.iter().map(String::as_str).collect();
        let parents = self.shown_block_parents(txn, &shown_refs);
        let top_comments_blocks: HashSet<&str> = comments_containers
            .iter()
            .map(String::as_str)
            .filter(|id| !parents.contains_key(*id))
            .collect();
        if top_comments_blocks.is_empty() {
            return;
        }

        for id in comment_ids {
            let Some(parent) = parents.get(&id) else {
                continue;
            };
            if !top_comments_blocks.contains(parent.as_str()) {
                continue;
            }
            let Some(Out::Any(Any::String(author))) =
                self.fields.get(txn, &field_key(&id, "author"))
            else {
                continue;
            };
            let author = author.trim();
            if author.is_empty() {
                continue;
            }
            let Some(Out::Any(Any::String(body))) = self.fields.get(txn, &field_key(&id, "body"))
            else {
                continue;
            };
            if body.trim().is_empty() {
                continue;
            }
            let Some(Out::Any(Any::String(created_at))) =
                self.fields.get(txn, &field_key(&id, "createdAt"))
            else {
                continue;
            };
            let created_at = created_at.trim();
            if chrono::DateTime::parse_from_rfc3339(created_at).is_err() {
                continue;
            }
            let reply_to = match self.fields.get(txn, &field_key(&id, "replyTo")) {
                Some(Out::Any(Any::String(target))) if !target.trim().is_empty() => {
                    Some(target.trim().to_owned())
                }
                _ => None,
            };
            let body_plain = strip_html_plain(&body);
            let content_key = comment_content_key(author, created_at, &body_plain);
            let comment_mentions = planrs_automation::extract_comment_mention_ids(&body)
                .into_iter()
                .chain(extract_comment_group_mention_ids(&body));
            for user_id in comment_mentions {
                let source_key = format!("comment:{id}");
                snapshot
                    .mentions
                    .entry((user_id.clone(), source_key.clone()))
                    .or_insert_with(|| MentionTarget {
                        user_id,
                        source_key,
                        content_key: content_key.clone(),
                        block_id: Some(id.clone()),
                        property: None,
                        excerpt: body_plain.clone(),
                    });
            }
            snapshot.comments.insert(
                id.clone(),
                CommentSnapshot {
                    id,
                    parent_block_id: parent.clone(),
                    author: author.to_owned(),
                    created_at: created_at.to_owned(),
                    body_plain,
                    reply_to,
                },
            );
        }
    }

    fn scan_field_mentions<T: ReadTxn>(&self, txn: &T, snapshot: &mut NotificationSnapshot) {
        let mut mentioned_blocks: HashSet<String> = HashSet::new();
        let mut field_mentions: Vec<(String, String, Vec<String>)> = Vec::new();
        for (key, value) in self.fields.iter(txn) {
            let Out::Any(any) = value else {
                continue;
            };
            if !any_has_user(&any) {
                continue;
            }
            let Some((block_id, field_name)) = split_field_key(key) else {
                continue;
            };
            let Some(block) = self.page_blocks.get(txn, block_id) else {
                continue;
            };
            let block_type = Self::stored_block_type(&block);
            if block_type == "comment" || block_type == "recurring_task" {
                continue;
            }
            let mut users = Vec::new();
            collect_users_from_any(&any, &mut users);
            if !users.is_empty() {
                mentioned_blocks.insert(block_id.to_owned());
                field_mentions.push((block_id.to_owned(), field_name.to_owned(), users));
            }
        }
        if field_mentions.is_empty() {
            return;
        }

        let mut fields_by_block: HashMap<String, BTreeMap<String, String>> =
            HashMap::with_capacity(mentioned_blocks.len());
        for (key, value) in self.fields.iter(txn) {
            let Out::Any(any) = value else {
                continue;
            };
            let Some((block_id, field_name)) = split_field_key(key) else {
                continue;
            };
            if !mentioned_blocks.contains(block_id) {
                continue;
            }
            let serialized = serde_json::to_string(&any).unwrap_or_default();
            fields_by_block
                .entry(block_id.to_owned())
                .or_default()
                .insert(field_name.to_owned(), serialized);
        }

        for (block_id, field_name, users) in field_mentions {
            let canonical = fields_by_block.get(&block_id).map_or_default(|entries| {
                entries
                    .iter()
                    .map(|(k, v)| format!("{k}={v}"))
                    .collect::<Vec<_>>()
                    .join("\n")
            });
            let source_key = format!("field:{block_id}:{field_name}");
            let content_key = format!("field:{field_name}:{:016x}", fnv1a64(&[&canonical]));
            for user_id in users {
                snapshot
                    .mentions
                    .entry((user_id.clone(), source_key.clone()))
                    .or_insert_with(|| MentionTarget {
                        user_id,
                        source_key: source_key.clone(),
                        content_key: content_key.clone(),
                        block_id: Some(block_id.clone()),
                        property: None,
                        excerpt: String::new(),
                    });
            }
        }
    }

    fn scan_property_mentions(&self, snapshot: &mut NotificationSnapshot) {
        let maybe_has_user = {
            let txn = self.doc.transact();
            self.properties
                .iter(&txn)
                .any(|(_, value)| !matches!(value, Out::Any(any) if !any_has_user(&any)))
        };
        if !maybe_has_user {
            return;
        }
        if let Ok(properties) = self.get_properties() {
            for (prop_name, value) in properties {
                let mut users = Vec::new();
                collect_users_from_json(&value, &mut users);
                if !users.is_empty() {
                    let source_key = format!("prop:{prop_name}");
                    for user_id in users {
                        snapshot
                            .mentions
                            .entry((user_id.clone(), source_key.clone()))
                            .or_insert_with(|| MentionTarget {
                                user_id,
                                source_key: source_key.clone(),
                                content_key: source_key.clone(),
                                block_id: None,
                                property: Some(prop_name.clone()),
                                excerpt: format!("Assigned in {prop_name}"),
                            });
                    }
                }
            }
        }
    }

    #[must_use]
    pub fn notification_snapshot(&self) -> NotificationSnapshot {
        let mut snapshot = NotificationSnapshot::default();
        {
            let txn = self.doc.transact();
            Self::scan_body_mentions(&txn, &mut snapshot);
            Self::scan_label_mentions(&txn, &mut snapshot);
            self.scan_comments(&txn, &mut snapshot);
            self.scan_field_mentions(&txn, &mut snapshot);
        }
        self.scan_property_mentions(&mut snapshot);
        snapshot
    }

    #[cfg(feature = "server")]
    pub fn refresh_notification_snapshot(
        &self,
        snapshot: &mut NotificationSnapshot,
        dirty: &NotificationDirty,
    ) -> bool {
        let needs_fields = dirty.needs_fields(snapshot);
        if dirty.bits == 0 && !needs_fields {
            return false;
        }
        let body_dirty = dirty.bits & NotificationDirty::BODY != 0;
        let labels_dirty = dirty.bits & NotificationDirty::LABELS != 0;
        let comments_dirty = dirty.bits & NotificationDirty::COMMENTS != 0;
        let properties_dirty = dirty.bits & NotificationDirty::PROPERTIES != 0;
        if body_dirty || labels_dirty || comments_dirty || needs_fields {
            let txn = self.doc.transact();
            if body_dirty {
                snapshot
                    .mentions
                    .retain(|_, mention| !mention.source_key.starts_with("body:"));
                Self::scan_body_mentions(&txn, snapshot);
            }
            if labels_dirty {
                snapshot
                    .mentions
                    .retain(|_, mention| !mention.source_key.starts_with("label:"));
                Self::scan_label_mentions(&txn, snapshot);
            }
            if comments_dirty {
                snapshot.comments.clear();
                snapshot
                    .mentions
                    .retain(|_, mention| !mention.source_key.starts_with("comment:"));
                self.scan_comments(&txn, snapshot);
            }
            if needs_fields {
                snapshot
                    .mentions
                    .retain(|_, mention| !mention.source_key.starts_with("field:"));
                self.scan_field_mentions(&txn, snapshot);
            }
        }
        if properties_dirty {
            snapshot
                .mentions
                .retain(|_, mention| !mention.source_key.starts_with("prop:"));
            self.scan_property_mentions(snapshot);
        }
        true
    }
}

impl NotificationSnapshot {
    fn visit_dedup_keys(&self, document_id: &str, mut f: impl FnMut(String) -> bool) {
        for mention in self.mentions.values() {
            if !f(mention_dedup_key(document_id, mention)) {
                return;
            }
        }
        if self.comments.is_empty() {
            return;
        }
        let by_root = thread_participants(&self.comments);
        if by_root.is_empty() {
            return;
        }
        for comment in self.comments.values() {
            let Some(root_id) = comment.reply_to.as_deref() else {
                continue;
            };
            let Some(participants) = by_root.get(root_id) else {
                continue;
            };
            let root = self.comments.get(root_id);
            for &recipient_id in participants {
                if recipient_id == comment.author.as_str() {
                    continue;
                }
                if !f(reply_dedup_key(comment, root, recipient_id)) {
                    return;
                }
            }
        }
    }

    #[cfg(feature = "server")]
    pub fn seed_seen_keys<S: std::hash::BuildHasher>(
        &self,
        document_id: &str,
        seen: &mut HashSet<String, S>,
    ) {
        if seen.len() >= MAX_SEEN_KEYS {
            return;
        }
        self.visit_dedup_keys(document_id, |key| {
            if seen.len() >= MAX_SEEN_KEYS {
                return false;
            }
            seen.insert(key);
            true
        });
    }

    #[must_use]
    pub fn all_dedup_keys(&self, document_id: &str) -> HashSet<String> {
        let mut keys = HashSet::with_capacity(self.mentions.len() + self.comments.len());
        self.visit_dedup_keys(document_id, |key| {
            keys.insert(key);
            true
        });
        keys
    }
}

#[must_use]
pub fn diff_notification_snapshots(
    before: &NotificationSnapshot,
    after: &NotificationSnapshot,
    document_id: &str,
) -> Vec<DetectedDocumentNotification> {
    let has_new_reply = after
        .comments
        .iter()
        .any(|(id, comment)| comment.reply_to.is_some() && !before.comments.contains_key(id));
    let has_new_mention = after
        .mentions
        .keys()
        .any(|key| !before.mentions.contains_key(key));
    if !has_new_reply && !has_new_mention {
        return Vec::new();
    }

    let mut out = Vec::new();
    let mut replied_pairs: HashSet<(&str, &str)> = HashSet::new();
    let before_keys = before.all_dedup_keys(document_id);

    if has_new_reply {
        let by_root = thread_participants(&after.comments);
        for (comment_id, comment) in &after.comments {
            if before.comments.contains_key(comment_id) {
                continue;
            }
            let Some(root_id) = comment.reply_to.as_deref() else {
                continue;
            };
            let Some(participants) = by_root.get(root_id) else {
                continue;
            };
            let root = after.comments.get(root_id);
            for &recipient_id in participants {
                if recipient_id == comment.author.as_str() {
                    continue;
                }
                let dedup_key = reply_dedup_key(comment, root, recipient_id);
                replied_pairs.insert((recipient_id, comment_id.as_str()));
                if before_keys.contains(&dedup_key) {
                    continue;
                }
                out.push(DetectedDocumentNotification::CommentReply {
                    dedup_key,
                    recipient_id: recipient_id.to_owned(),
                    comment_id: comment_id.clone(),
                    root_comment_id: root_id.to_owned(),
                    excerpt: comment.body_plain.clone(),
                });
            }
        }
    }

    if has_new_mention {
        for (key, mention) in &after.mentions {
            if before.mentions.contains_key(key) {
                continue;
            }
            if let Some(comment_id) = mention.source_key.strip_prefix("comment:")
                && replied_pairs.contains(&(mention.user_id.as_str(), comment_id))
            {
                continue;
            }
            let dedup_key = mention_dedup_key(document_id, mention);
            if before_keys.contains(&dedup_key) {
                continue;
            }
            out.push(DetectedDocumentNotification::Mention {
                dedup_key,
                recipient_id: mention.user_id.clone(),
                block_id: mention.block_id.clone(),
                property: mention.property.clone(),
                excerpt: mention.excerpt.clone(),
            });
        }
    }

    out
}

fn diff_into_seen<S: std::hash::BuildHasher>(
    before: &NotificationSnapshot,
    after: &NotificationSnapshot,
    document_id: &str,
    seen: &mut HashSet<String, S>,
    overflow_before: Option<&HashSet<String>>,
) -> Vec<DetectedDocumentNotification> {
    let mut out = Vec::new();
    let mut replied_pairs: HashSet<(&str, &str)> = HashSet::new();
    let mut touched_roots: HashSet<&str> = HashSet::new();
    let mut has_new_reply = false;
    for (comment_id, comment) in &after.comments {
        if before.comments.get(comment_id) != Some(comment) {
            if let Some(root_id) = comment.reply_to.as_deref() {
                touched_roots.insert(root_id);
                if !before.comments.contains_key(comment_id) {
                    has_new_reply = true;
                }
            } else {
                touched_roots.insert(comment_id.as_str());
            }
        }
    }
    for (comment_id, comment) in &before.comments {
        if after.comments.get(comment_id) != Some(comment) {
            if let Some(root_id) = comment.reply_to.as_deref() {
                touched_roots.insert(root_id);
            } else {
                touched_roots.insert(comment_id.as_str());
            }
        }
    }

    if !touched_roots.is_empty() {
        let by_root = thread_participants(&after.comments);
        if has_new_reply {
            for (comment_id, comment) in &after.comments {
                if before.comments.contains_key(comment_id) {
                    continue;
                }
                let Some(root_id) = comment.reply_to.as_deref() else {
                    continue;
                };
                let Some(participants) = by_root.get(root_id) else {
                    continue;
                };
                let root = after.comments.get(root_id);
                for &recipient_id in participants {
                    if recipient_id == comment.author.as_str() {
                        continue;
                    }
                    let dedup_key = reply_dedup_key(comment, root, recipient_id);
                    replied_pairs.insert((recipient_id, comment_id.as_str()));
                    let already = seen.contains(&dedup_key)
                        || overflow_before.is_some_and(|keys| keys.contains(&dedup_key));
                    if !already {
                        out.push(DetectedDocumentNotification::CommentReply {
                            dedup_key: dedup_key.clone(),
                            recipient_id: recipient_id.to_owned(),
                            comment_id: comment_id.clone(),
                            root_comment_id: root_id.to_owned(),
                            excerpt: comment.body_plain.clone(),
                        });
                    }
                    if seen.len() < MAX_SEEN_KEYS {
                        seen.insert(dedup_key);
                    }
                }
            }
        }
        if seen.len() < MAX_SEEN_KEYS {
            for comment in after.comments.values() {
                let Some(root_id) = comment.reply_to.as_deref() else {
                    continue;
                };
                if !touched_roots.contains(root_id) {
                    continue;
                }
                let Some(participants) = by_root.get(root_id) else {
                    continue;
                };
                let root = after.comments.get(root_id);
                for &recipient_id in participants {
                    if recipient_id == comment.author.as_str() {
                        continue;
                    }
                    if seen.len() >= MAX_SEEN_KEYS {
                        break;
                    }
                    seen.insert(reply_dedup_key(comment, root, recipient_id));
                }
            }
        }
    }

    for (key, mention) in &after.mentions {
        let existed = before.mentions.get(key);
        if existed == Some(mention) {
            continue;
        }
        let dedup_key = mention_dedup_key(document_id, mention);
        if existed.is_none() {
            let suppressed_by_reply =
                mention
                    .source_key
                    .strip_prefix("comment:")
                    .is_some_and(|comment_id| {
                        replied_pairs.contains(&(mention.user_id.as_str(), comment_id))
                    });
            if !suppressed_by_reply {
                let already = seen.contains(&dedup_key)
                    || overflow_before.is_some_and(|keys| keys.contains(&dedup_key));
                if !already {
                    out.push(DetectedDocumentNotification::Mention {
                        dedup_key: dedup_key.clone(),
                        recipient_id: mention.user_id.clone(),
                        block_id: mention.block_id.clone(),
                        property: mention.property.clone(),
                        excerpt: mention.excerpt.clone(),
                    });
                }
            }
        }
        if seen.len() < MAX_SEEN_KEYS {
            seen.insert(dedup_key);
        }
    }

    out
}

pub fn diff_notification_snapshots_with_seen<S: std::hash::BuildHasher>(
    before: &NotificationSnapshot,
    after: &NotificationSnapshot,
    document_id: &str,
    seen: &mut HashSet<String, S>,
) -> Vec<DetectedDocumentNotification> {
    let mut overflow_before: Option<HashSet<String>> = None;
    before.visit_dedup_keys(document_id, |key| {
        if seen.len() < MAX_SEEN_KEYS {
            seen.insert(key);
        } else if !seen.contains(&key) {
            overflow_before.get_or_insert_with(HashSet::new).insert(key);
        }
        true
    });
    diff_into_seen(before, after, document_id, seen, overflow_before.as_ref())
}

#[cfg(feature = "server")]
pub fn diff_notification_snapshots_incremental<S: std::hash::BuildHasher>(
    before: &NotificationSnapshot,
    after: &NotificationSnapshot,
    document_id: &str,
    seen: &mut HashSet<String, S>,
) -> Vec<DetectedDocumentNotification> {
    if seen.len() >= MAX_SEEN_KEYS {
        return diff_notification_snapshots_with_seen(before, after, document_id, seen);
    }
    diff_into_seen(before, after, document_id, seen, None)
}
