use std::collections::{BTreeMap, HashSet};

use serde_json::Value;
use yrs::{Any, Map, Out, ReadTxn, Transact, Xml, XmlFragment};

use crate::blocks::{FIELD_KEY_SEPARATOR, field_key, page_block_id, split_field_key};
use crate::labels::{label_elements, label_plain_text};
use crate::search_text::body_chunk_key_from_branch;
use crate::{BODY_ROOT, CrdtDocument, MENTION_NODE, MENTION_USER_ATTR, rich_text_bridge};

const USER_VALUE_KEY: &str = "$user";
const GROUP_MENTION_PREFIX: &str = "group:";
const MAX_EXCERPT_CHARS: usize = 200;
const MAX_SEEN_KEYS: usize = 4096;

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
    let mut ids = std::collections::BTreeSet::new();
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

fn collect_users_from_any(value: &Any, out: &mut Vec<String>) {
    let mut pending = vec![value];
    while let Some(current) = pending.pop() {
        match current {
            Any::Map(entries) => {
                if let Some(Any::String(id)) = entries.get(USER_VALUE_KEY)
                    && !id.is_empty()
                {
                    out.push(id.to_string());
                }
                pending.extend(entries.values());
            }
            Any::Array(items) => pending.extend(items.iter()),
            _ => {}
        }
    }
}

fn collect_users_from_json(value: &Value, out: &mut Vec<String>) {
    let mut pending = vec![value];
    while let Some(current) = pending.pop() {
        match current {
            Value::Object(entries) => {
                if let Some(Value::String(id)) = entries.get(USER_VALUE_KEY)
                    && !id.is_empty()
                {
                    out.push(id.clone());
                }
                pending.extend(entries.values());
            }
            Value::Array(items) => pending.extend(items.iter()),
            _ => {}
        }
    }
}

impl CrdtDocument {
    #[must_use]
    pub fn notification_snapshot(&self) -> NotificationSnapshot {
        let mut snapshot = NotificationSnapshot::default();
        let txn = self.doc.transact();

        if let Some(body) = txn.get_xml_fragment(BODY_ROOT) {
            for (idx, child) in rich_text_bridge::children_of(&body, &txn)
                .into_iter()
                .enumerate()
            {
                let Out::YXmlElement(el) = child else {
                    continue;
                };
                let chunk_key =
                    body_chunk_key_from_branch(el.as_ref()).unwrap_or_else(|| format!("b:{idx}"));
                let mut found_users = Vec::new();
                if el.tag().as_ref() == MENTION_NODE
                    && let Some(Out::Any(Any::String(id))) =
                        el.get_attribute(&txn, MENTION_USER_ATTR)
                    && !id.is_empty()
                {
                    found_users.push(id.to_string());
                }
                for node in el.successors(&txn) {
                    let yrs::XmlOut::Element(desc) = node else {
                        continue;
                    };
                    if desc.tag().as_ref() != MENTION_NODE {
                        continue;
                    }
                    if let Some(Out::Any(Any::String(id))) =
                        desc.get_attribute(&txn, MENTION_USER_ATTR)
                        && !id.is_empty()
                    {
                        found_users.push(id.to_string());
                    }
                }
                if !found_users.is_empty() {
                    let excerpt = rich_text_bridge::read(
                        &txn,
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

        for (entry_id, label_el) in label_elements(&txn) {
            let mut found_users = Vec::new();
            for node in label_el.successors(&txn) {
                let yrs::XmlOut::Element(desc) = node else {
                    continue;
                };
                if desc.tag().as_ref() != MENTION_NODE {
                    continue;
                }
                if let Some(Out::Any(Any::String(id))) = desc.get_attribute(&txn, MENTION_USER_ATTR)
                    && !id.is_empty()
                {
                    found_users.push(id.to_string());
                }
            }
            if !found_users.is_empty() {
                let excerpt = rich_text_bridge::read(
                    &txn,
                    &rich_text_bridge::Unit::element(&label_el),
                    planrs_richtext::Embeds::Skip,
                )
                .map_or_else(
                    |_| truncate_excerpt(&label_plain_text(&txn, &label_el)),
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

        let has_comments = self
            .page_blocks
            .iter(&txn)
            .any(|(_, stored)| Self::stored_block_type(&stored) == "comments");
        if has_comments {
            let shown = self.shown_blocks(&txn);
            let top_comments_blocks: HashSet<&str> = shown
                .top()
                .filter_map(|(_, block)| {
                    (block.get("type").and_then(Value::as_str) == Some("comments"))
                        .then(|| page_block_id(block))
                        .flatten()
                })
                .collect();
            for (_, block) in &shown.blocks {
                if block.get("type").and_then(Value::as_str) != Some("comment") {
                    continue;
                }
                let Some(id) = page_block_id(block) else {
                    continue;
                };
                if id.contains(FIELD_KEY_SEPARATOR) {
                    continue;
                }
                let Some(parent) = shown.parents.get(id) else {
                    continue;
                };
                if !top_comments_blocks.contains(parent.as_str()) {
                    continue;
                }
                let Some(Out::Any(Any::String(author))) =
                    self.fields.get(&txn, &field_key(id, "author"))
                else {
                    continue;
                };
                let author = author.trim();
                if author.is_empty() {
                    continue;
                }
                let Some(Out::Any(Any::String(body))) =
                    self.fields.get(&txn, &field_key(id, "body"))
                else {
                    continue;
                };
                if body.trim().is_empty() {
                    continue;
                }
                let Some(Out::Any(Any::String(created_at))) =
                    self.fields.get(&txn, &field_key(id, "createdAt"))
                else {
                    continue;
                };
                let created_at = created_at.trim();
                if chrono::DateTime::parse_from_rfc3339(created_at).is_err() {
                    continue;
                }
                let reply_to = match self.fields.get(&txn, &field_key(id, "replyTo")) {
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
                            block_id: Some(id.to_owned()),
                            property: None,
                            excerpt: body_plain.clone(),
                        });
                }
                snapshot.comments.insert(
                    id.to_owned(),
                    CommentSnapshot {
                        id: id.to_owned(),
                        parent_block_id: parent.clone(),
                        author: author.to_owned(),
                        created_at: created_at.to_owned(),
                        body_plain,
                        reply_to,
                    },
                );
            }
        }

        let mut fields_by_block: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
        let mut field_mentions: Vec<(String, String, Vec<String>)> = Vec::new();
        for (key, value) in self.fields.iter(&txn) {
            let Out::Any(any) = value else {
                continue;
            };
            let Some((block_id, field_name)) = split_field_key(key) else {
                continue;
            };
            let Some(block) = self.page_blocks.get(&txn, block_id) else {
                continue;
            };
            let block_type = Self::stored_block_type(&block);
            if block_type == "comment" || block_type == "recurring_task" {
                continue;
            }
            let serialized = serde_json::to_string(&any).unwrap_or_default();
            fields_by_block
                .entry(block_id.to_owned())
                .or_default()
                .insert(field_name.to_owned(), serialized);
            let mut users = Vec::new();
            collect_users_from_any(&any, &mut users);
            if !users.is_empty() {
                field_mentions.push((block_id.to_owned(), field_name.to_owned(), users));
            }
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

        drop(txn);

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

        snapshot
    }
}

impl NotificationSnapshot {
    #[must_use]
    pub fn all_dedup_keys(&self, document_id: &str) -> HashSet<String> {
        let mut keys = HashSet::new();
        for mention in self.mentions.values() {
            keys.insert(mention_dedup_key(document_id, mention));
        }
        for (comment_id, comment) in &self.comments {
            let Some(root_id) = comment.reply_to.as_deref() else {
                continue;
            };
            let root = self.comments.get(root_id);
            let mut recipients = HashSet::new();
            if let Some(root) = root
                && root.author != comment.author
            {
                recipients.insert(root.author.as_str());
            }
            for other in self.comments.values() {
                if other.id != *comment_id
                    && other.reply_to.as_deref() == Some(root_id)
                    && other.author != comment.author
                {
                    recipients.insert(other.author.as_str());
                }
            }
            for recipient_id in recipients {
                keys.insert(reply_dedup_key(comment, root, recipient_id));
            }
        }
        keys
    }
}

#[must_use]
pub fn diff_notification_snapshots(
    before: &NotificationSnapshot,
    after: &NotificationSnapshot,
    document_id: &str,
) -> Vec<DetectedDocumentNotification> {
    let mut out = Vec::new();
    let mut replied_pairs: HashSet<(String, String)> = HashSet::new();
    let before_keys = before.all_dedup_keys(document_id);

    for (comment_id, comment) in &after.comments {
        if before.comments.contains_key(comment_id) {
            continue;
        }
        let Some(root_id) = comment.reply_to.as_deref() else {
            continue;
        };
        let root = after.comments.get(root_id);
        let mut recipients = HashSet::new();
        if let Some(root) = root
            && root.author != comment.author
        {
            recipients.insert(root.author.clone());
        }
        for other in after.comments.values() {
            if other.id != *comment_id
                && other.reply_to.as_deref() == Some(root_id)
                && other.author != comment.author
            {
                recipients.insert(other.author.clone());
            }
        }
        let mut sorted: Vec<String> = recipients.into_iter().collect();
        sorted.sort();
        for recipient_id in sorted {
            let dedup_key = reply_dedup_key(comment, root, &recipient_id);
            replied_pairs.insert((recipient_id.clone(), comment_id.clone()));
            if before_keys.contains(&dedup_key) {
                continue;
            }
            out.push(DetectedDocumentNotification::CommentReply {
                dedup_key,
                recipient_id,
                comment_id: comment_id.clone(),
                root_comment_id: root_id.to_owned(),
                excerpt: comment.body_plain.clone(),
            });
        }
    }

    for (key, mention) in &after.mentions {
        if before.mentions.contains_key(key) {
            continue;
        }
        if let Some(comment_id) = mention.source_key.strip_prefix("comment:")
            && replied_pairs.contains(&(mention.user_id.clone(), comment_id.to_owned()))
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

    out
}

pub fn diff_notification_snapshots_with_seen<S: std::hash::BuildHasher>(
    before: &NotificationSnapshot,
    after: &NotificationSnapshot,
    document_id: &str,
    seen: &mut HashSet<String, S>,
) -> Vec<DetectedDocumentNotification> {
    for key in before.all_dedup_keys(document_id) {
        if seen.len() >= MAX_SEEN_KEYS {
            break;
        }
        seen.insert(key);
    }
    let detected = diff_notification_snapshots(before, after, document_id)
        .into_iter()
        .filter(|item| !seen.contains(item.dedup_key()))
        .collect::<Vec<_>>();
    for key in after.all_dedup_keys(document_id) {
        if seen.len() >= MAX_SEEN_KEYS {
            break;
        }
        seen.insert(key);
    }
    detected
}
