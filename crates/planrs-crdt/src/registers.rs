use std::collections::{BTreeSet, HashSet};

use planrs_api::DocumentId;
use serde_json::Value;
use uuid::Uuid;
use yrs::{Any, Array, GetString, Map, ReadTxn, Transact, Xml, XmlFragment};

use crate::blocks::{FIELD_KEY_SEPARATOR, FIELDS_ROOT, field_key, page_block_id, split_field_key};
use crate::{
    BODY_ROOT, CrdtDocument, CrdtError, LABELS_ROOT, MENTION_NODE, MENTION_USER_ATTR, update_skim,
};
pub const REFERENCES_ROOT: &str = "map:references";
pub const MENTIONS_ROOT: &str = "map:mentions";
pub const COMMENTERS_ROOT: &str = "map:commenters";
const USER_VALUE_KEY: &str = "$user";
const BLOB_VALUE_KEY: &str = "blob";
const BLOB_URL_PREFIX: &str = "/api/blobs/";
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ReferenceNeed {
    Properties,
    All,
}

impl ReferenceNeed {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Properties => "properties",
            Self::All => "all",
        }
    }

    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "properties" => Some(Self::Properties),
            "all" => Some(Self::All),
            _ => None,
        }
    }
}
pub const MAX_REFERENCES: usize = 10_000;

impl CrdtDocument {
    #[must_use]
    pub fn references(&self) -> Vec<(String, ReferenceNeed)> {
        let txn = self.doc.transact();
        let mut references: Vec<(String, ReferenceNeed)> = self
            .references
            .iter(&txn)
            .filter_map(|(id, value)| match value {
                yrs::Out::Any(Any::String(need)) => {
                    ReferenceNeed::parse(&need).map(|need| (id.to_owned(), need))
                }
                _ => None,
            })
            .collect();
        references.sort_unstable();
        references.truncate(MAX_REFERENCES);
        references
    }
    pub fn set_reference(&mut self, id: &str, need: ReferenceNeed) -> Result<(), CrdtError> {
        if id.is_empty() {
            return Err(CrdtError::EmptyName("reference"));
        }
        self.references.try_update(
            &mut self.doc.transact_mut(),
            id,
            Any::String(need.as_str().into()),
        );
        Ok(())
    }
    pub fn remove_reference(&mut self, id: &str) -> bool {
        self.references
            .remove(&mut self.doc.transact_mut(), id)
            .is_some()
    }
    #[must_use]
    pub fn mentions(&self) -> Vec<String> {
        let txn = self.doc.transact();
        let mut mentions: Vec<String> = self
            .mentions
            .iter(&txn)
            .filter(|(_, value)| matches!(value, yrs::Out::Any(Any::Bool(true))))
            .map(|(id, _)| id.to_owned())
            .collect();
        mentions.sort_unstable();
        mentions.truncate(MAX_REFERENCES);
        mentions
    }
    pub fn set_mention(&mut self, id: &str) -> Result<(), CrdtError> {
        if id.is_empty() {
            return Err(CrdtError::EmptyName("mention"));
        }
        self.mentions
            .try_update(&mut self.doc.transact_mut(), id, Any::Bool(true));
        Ok(())
    }
    pub fn remove_mention(&mut self, id: &str) -> bool {
        self.mentions
            .remove(&mut self.doc.transact_mut(), id)
            .is_some()
    }
    #[must_use]
    pub fn commenters(&self) -> Vec<String> {
        let txn = self.doc.transact();
        let mut commenters: Vec<String> = self
            .commenters
            .iter(&txn)
            .filter(|(_, value)| matches!(value, yrs::Out::Any(Any::Bool(true))))
            .map(|(id, _)| id.to_owned())
            .collect();
        commenters.sort_unstable();
        commenters.truncate(MAX_REFERENCES);
        commenters
    }
    pub fn set_commenter(&mut self, id: &str) -> Result<(), CrdtError> {
        if id.is_empty() {
            return Err(CrdtError::EmptyName("commenter"));
        }
        self.commenters
            .try_update(&mut self.doc.transact_mut(), id, Any::Bool(true));
        Ok(())
    }
    pub fn remove_commenter(&mut self, id: &str) -> bool {
        self.commenters
            .remove(&mut self.doc.transact_mut(), id)
            .is_some()
    }
    #[must_use]
    pub fn commented_members(&self) -> BTreeSet<String> {
        let txn = self.doc.transact();
        if !self
            .page_blocks
            .iter(&txn)
            .any(|(_, stored)| Self::stored_block_type(&stored) == "comments")
        {
            return BTreeSet::new();
        }
        let shown = self.shown_blocks(&txn);
        let top_comments_blocks: HashSet<&str> = shown
            .top()
            .filter_map(|(_, block)| {
                (block.get("type").and_then(Value::as_str) == Some("comments"))
                    .then(|| page_block_id(block))
                    .flatten()
            })
            .collect();
        if top_comments_blocks.is_empty() {
            return BTreeSet::new();
        }
        let mut members = BTreeSet::new();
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
            let Some(yrs::Out::Any(Any::String(author))) =
                self.fields.get(&txn, &field_key(id, "author"))
            else {
                continue;
            };
            if author.trim().is_empty() {
                continue;
            }
            let Some(yrs::Out::Any(Any::String(body))) =
                self.fields.get(&txn, &field_key(id, "body"))
            else {
                continue;
            };
            if body.trim().is_empty() {
                continue;
            }
            let Some(yrs::Out::Any(Any::String(created_at))) =
                self.fields.get(&txn, &field_key(id, "createdAt"))
            else {
                continue;
            };
            if chrono::DateTime::parse_from_rfc3339(created_at.trim()).is_err() {
                continue;
            }
            members.insert(author.to_string());
        }
        members
    }
    pub fn reconcile_commenters(&mut self) -> bool {
        let active: BTreeSet<String> = self
            .commented_members()
            .into_iter()
            .take(MAX_REFERENCES)
            .collect();
        let mut txn = self.doc.transact_mut();
        let registered: BTreeSet<String> = self
            .commenters
            .iter(&txn)
            .filter(|(_, value)| matches!(value, yrs::Out::Any(Any::Bool(true))))
            .map(|(id, _)| id.to_owned())
            .collect();
        let mut changed = false;
        for id in registered.difference(&active) {
            self.commenters.remove(&mut txn, id);
            changed = true;
        }
        for id in active.difference(&registered) {
            self.commenters
                .insert(&mut txn, id.as_str(), Any::Bool(true));
            changed = true;
        }
        changed
    }
    #[must_use]
    pub fn mentioned_members(&self) -> BTreeSet<String> {
        use yrs::{Xml as _, XmlFragment as _};
        let names: Vec<String> = self
            .doc
            .transact()
            .root_refs()
            .map(|(name, _)| name.to_owned())
            .collect();
        let mut members = BTreeSet::new();
        for name in names {
            if name == BODY_ROOT || name == LABELS_ROOT {
                let fragment = self.doc.get_or_insert_xml_fragment(name.as_str());
                let txn = self.doc.transact();
                for node in fragment.successors(&txn) {
                    let yrs::XmlOut::Element(element) = node else {
                        continue;
                    };
                    if element.tag().as_ref() != MENTION_NODE {
                        continue;
                    }
                    if let Some(yrs::Out::Any(Any::String(id))) =
                        element.get_attribute(&txn, MENTION_USER_ATTR)
                        && !id.is_empty()
                    {
                        members.insert(id.to_string());
                    }
                }
            } else if name == FIELDS_ROOT {
                let txn = self.doc.transact();
                for (key, value) in self.fields.iter(&txn) {
                    let yrs::Out::Any(value) = value else {
                        continue;
                    };
                    if let Some((id, field_name)) = split_field_key(key)
                        && let Some(block) = self.page_blocks.get(&txn, id)
                    {
                        mentioned_in_value(&value, &mut members);
                        if field_name == "body"
                            && Self::stored_block_type(&block) == "comment"
                            && let Any::String(html) = &value
                        {
                            members.extend(planrs_automation::extract_comment_mention_ids(html));
                        }
                    }
                }
            } else if name.starts_with(update_skim::MAP_ROOT_PREFIX)
                && name != MENTIONS_ROOT
                && name != COMMENTERS_ROOT
                && name != crate::AUTOMATION_TRACES_ROOT
            {
                let map = self.doc.get_or_insert_map(name.as_str());
                let txn = self.doc.transact();
                for (_, value) in map.iter(&txn) {
                    if let yrs::Out::Any(value) = value {
                        mentioned_in_value(&value, &mut members);
                    }
                }
            }
        }
        members
    }
    pub fn reconcile_mentions(&mut self) -> bool {
        let mentioned: BTreeSet<String> = self
            .mentioned_members()
            .into_iter()
            .take(MAX_REFERENCES)
            .collect();
        let mut txn = self.doc.transact_mut();
        let registered: BTreeSet<String> = self
            .mentions
            .iter(&txn)
            .filter(|(_, value)| matches!(value, yrs::Out::Any(Any::Bool(true))))
            .map(|(id, _)| id.to_owned())
            .collect();
        let mut changed = false;
        for id in registered.difference(&mentioned) {
            self.mentions.remove(&mut txn, id);
            changed = true;
        }
        for id in mentioned.difference(&registered) {
            self.mentions.insert(&mut txn, id.as_str(), Any::Bool(true));
            changed = true;
        }
        changed
    }
    #[must_use]
    pub fn referenced_blob_ids(&self) -> BTreeSet<DocumentId> {
        let names: Vec<String> = self
            .doc
            .transact()
            .root_refs()
            .map(|(name, _)| name.to_owned())
            .collect();
        let mut blobs = BTreeSet::new();
        for name in names {
            if name == FIELDS_ROOT {
                let txn = self.doc.transact();
                for (key, value) in self.fields.iter(&txn) {
                    let yrs::Out::Any(value) = value else {
                        continue;
                    };
                    if let Some((id, _)) = split_field_key(key)
                        && self.page_blocks.get(&txn, id).is_some()
                    {
                        blobs_in_value(&value, &mut blobs);
                    }
                }
            } else if name.starts_with(update_skim::MAP_ROOT_PREFIX)
                && name != MENTIONS_ROOT
                && name != COMMENTERS_ROOT
                && name != crate::AUTOMATION_TRACES_ROOT
            {
                let map = self.doc.get_or_insert_map(name.as_str());
                let txn = self.doc.transact();
                for (_, value) in map.iter(&txn) {
                    if let yrs::Out::Any(value) = value {
                        blobs_in_value(&value, &mut blobs);
                    }
                }
            } else if name.starts_with(update_skim::LIST_ROOT_PREFIX) {
                let list = self.doc.get_or_insert_array(name.as_str());
                let txn = self.doc.transact();
                for value in list.iter(&txn) {
                    if let yrs::Out::Any(value) = value {
                        blobs_in_value(&value, &mut blobs);
                    }
                }
            } else if name.starts_with(update_skim::TEXT_ROOT_PREFIX) {
                let fragment = self.doc.get_or_insert_xml_fragment(name.as_str());
                let txn = self.doc.transact();
                for node in fragment.successors(&txn) {
                    match node {
                        yrs::XmlOut::Element(element) => {
                            for (key, value) in element.attributes(&txn) {
                                if let yrs::Out::Any(value) = value {
                                    if key == BLOB_VALUE_KEY
                                        && let Any::String(raw) = &value
                                    {
                                        insert_blob_id(raw, &mut blobs);
                                    }
                                    blobs_in_value(&value, &mut blobs);
                                }
                            }
                        }
                        yrs::XmlOut::Text(text) => {
                            let content = text.get_string(&txn);
                            blobs_in_str(&content, &mut blobs);
                        }
                        yrs::XmlOut::Fragment(_) => {}
                    }
                }
            }
        }
        blobs
    }
}
fn insert_blob_id(raw: &str, blobs: &mut BTreeSet<DocumentId>) {
    if let Ok(uuid) = Uuid::parse_str(raw.trim()) {
        blobs.insert(DocumentId::from(uuid));
    }
}
fn blobs_in_str(text: &str, blobs: &mut BTreeSet<DocumentId>) {
    let mut rest = text;
    while let Some(pos) = rest.find(BLOB_URL_PREFIX) {
        let after = &rest[pos + BLOB_URL_PREFIX.len()..];
        if let Some(candidate) = after.get(..36) {
            insert_blob_id(candidate, blobs);
        }
        rest = after;
    }
}
fn blobs_in_value(value: &Any, blobs: &mut BTreeSet<DocumentId>) {
    let mut pending = vec![value];
    while let Some(value) = pending.pop() {
        match value {
            Any::Map(entries) => {
                if let Some(Any::String(id)) = entries.get(BLOB_VALUE_KEY) {
                    insert_blob_id(id, blobs);
                }
                pending.extend(entries.values());
            }
            Any::Array(items) => pending.extend(items.iter()),
            Any::String(text) => blobs_in_str(text, blobs),
            _ => {}
        }
    }
}
fn mentioned_in_value(value: &Any, members: &mut BTreeSet<String>) {
    let mut pending = vec![value];
    while let Some(value) = pending.pop() {
        match value {
            Any::Map(entries) => {
                if let Some(Any::String(id)) = entries.get(USER_VALUE_KEY)
                    && !id.is_empty()
                {
                    members.insert(id.to_string());
                }
                pending.extend(entries.values());
            }
            Any::Array(items) => pending.extend(items.iter()),
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn referenced_blob_ids_extracts_live_blocks_properties_and_richtext() {
        let mut doc = CrdtDocument::new();
        let doc_id = DocumentId::new();
        doc.declare_page(&doc_id.to_string()).unwrap();

        let image_blob = DocumentId::new();
        let file_blob = DocumentId::new();
        let link_blob = DocumentId::new();
        let prop_blob = DocumentId::new();
        let text_blob = DocumentId::new();
        let removed_blob = DocumentId::new();

        doc.insert_page_block(
            0,
            &json!({
                "id": "img-1",
                "type": "image",
                "blob": image_blob.to_string(),
                "alt": "hero",
            }),
        )
        .unwrap();
        doc.insert_page_block(
            1,
            &json!({
                "id": "file-1",
                "type": "file",
                "blob": file_blob.to_string(),
                "name": "spec.pdf",
            }),
        )
        .unwrap();
        doc.insert_page_block(
            2,
            &json!({
                "id": "link-1",
                "type": "link",
                "url": "https://example.com",
                "preview": {
                    "title": "Example",
                    "blob": link_blob.to_string(),
                },
            }),
        )
        .unwrap();
        doc.insert_page_block(
            3,
            &json!({
                "id": "text-1",
                "type": "text",
                "value": format!("<p>See /api/blobs/{text_blob} for details</p>"),
            }),
        )
        .unwrap();
        doc.insert_page_block(
            4,
            &json!({
                "id": "removed-img",
                "type": "image",
                "blob": removed_blob.to_string(),
            }),
        )
        .unwrap();
        doc.remove_page_block(4).unwrap();

        doc.create_property(
            &doc_id.to_string(),
            "attachment",
            &json!(format!("https://docs.example/api/blobs/{prop_blob}")),
            1000,
        )
        .unwrap();

        let referenced = doc.referenced_blob_ids();
        assert_eq!(
            referenced,
            BTreeSet::from([image_blob, file_blob, link_blob, prop_blob, text_blob])
        );
        assert!(!referenced.contains(&removed_blob));
    }
}
