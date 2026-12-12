//! Reference, mention, and commenter registers (`map:references`, `map:mentions`, `map:commenters`).

use std::collections::{BTreeSet, HashSet};

use serde_json::Value;
use yrs::{Any, Map, ReadTxn, Transact};

use crate::blocks::{FIELD_KEY_SEPARATOR, FIELDS_ROOT, field_key, page_block_id, split_field_key};
use crate::{
    BODY_ROOT, CrdtDocument, CrdtError, LABELS_ROOT, MENTION_NODE, MENTION_USER_ATTR, update_skim,
};

/// The documents a document depends on (DR-0060): the target's id to how
/// much of it a reader needs. The key is the target's id, so two people
/// registering one target leave one entry. A subscription that follows the
/// document is given what this names.
pub const REFERENCES_ROOT: &str = "map:references";

/// The members a document tags (DR-0060): the member's id, as the register
/// of references holds a target's. Whoever writes a mention of a member
/// writes the member here too, so who is tagged is known without reading
/// the document's text.
pub const MENTIONS_ROOT: &str = "map:mentions";

/// The members who have commented on a document (DR-0100, `FR-COLLAB-088`):
/// keyed by the member's id (`true`). Reconciled from active `comment` child
/// blocks under top-level `comments` blocks so where a member has commented
/// is projected without reading block payloads.
pub const COMMENTERS_ROOT: &str = "map:commenters";

/// The key of a plain value that names a member by id: a `user` property's
/// value is `{ "$user": "<id>" }` (FR-COLLAB-032).
const USER_VALUE_KEY: &str = "$user";

/// How much of a document it depends on a reader needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ReferenceNeed {
    /// Its properties.
    Properties,
    /// The whole document, and what that one depends on.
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

/// How many entries of a document's register are read: a document that
/// names more is followed for these, the smallest ids.
pub const MAX_REFERENCES: usize = 10_000;

impl CrdtDocument {
    /// The documents this one depends on, by id, and how much of each a
    /// reader needs: the register as stored, in ascending order of id, at
    /// most [`MAX_REFERENCES`]. An entry whose value is no need is skipped.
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

    /// Registers a document this one depends on, or changes how much of it
    /// a reader needs. The need it already has writes nothing.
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

    /// Takes a document out of the register. `false` when it was not there.
    pub fn remove_reference(&mut self, id: &str) -> bool {
        self.references
            .remove(&mut self.doc.transact_mut(), id)
            .is_some()
    }

    /// The members this document tags, by id: the register as stored, in
    /// ascending order, at most [`MAX_REFERENCES`]. An entry whose value is
    /// not `true` is skipped.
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

    /// Registers a member this document tags. A member it already tags
    /// writes nothing.
    pub fn set_mention(&mut self, id: &str) -> Result<(), CrdtError> {
        if id.is_empty() {
            return Err(CrdtError::EmptyName("mention"));
        }
        self.mentions
            .try_update(&mut self.doc.transact_mut(), id, Any::Bool(true));
        Ok(())
    }

    /// Takes a member out of the register. `false` when the member was not
    /// there.
    pub fn remove_mention(&mut self, id: &str) -> bool {
        self.mentions
            .remove(&mut self.doc.transact_mut(), id)
            .is_some()
    }

    /// The members who have commented on this document, by id: the register as
    /// stored, in ascending order, at most [`MAX_REFERENCES`]. An entry whose
    /// value is not `true` is skipped (`FR-COLLAB-088`, DR-0100).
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

    /// Registers a member as having commented on this document. A member
    /// already registered writes nothing (`FR-COLLAB-088`).
    pub fn set_commenter(&mut self, id: &str) -> Result<(), CrdtError> {
        if id.is_empty() {
            return Err(CrdtError::EmptyName("commenter"));
        }
        self.commenters
            .try_update(&mut self.doc.transact_mut(), id, Any::Bool(true));
        Ok(())
    }

    /// Takes a member out of the commenter register. `false` when the member
    /// was not there (`FR-COLLAB-088`).
    pub fn remove_commenter(&mut self, id: &str) -> bool {
        self.commenters
            .remove(&mut self.doc.transact_mut(), id)
            .is_some()
    }

    /// The members who have at least one active comment on this document, by
    /// id, read from its shown blocks and fields rather than from its register
    /// (`FR-COLLAB-090`, DR-0100): every shown `comment` block whose shown
    /// parent in `map:parents` is a top-level shown `comments` block and whose
    /// `map:fields` hold a non-empty `author`, non-empty `body`, and valid
    /// RFC 3339 `createdAt` timestamp (matching DR-0099 and `FR-COMMENT-014`).
    /// Deleted, retyped, orphaned, and malformed comments are excluded.
    #[must_use]
    pub fn commented_members(&self) -> BTreeSet<String> {
        let txn = self.doc.transact();
        // Fast path: pages without any `comments` block cannot have active
        // commenters; scanning `page_blocks` directly avoids serializing
        // every block and field on hot block-write paths (DR-0100).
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

    /// Brings `map:commenters` in line with [`Self::commented_members`]
    /// (`FR-COLLAB-090`, DR-0100): registers each active commenter and takes
    /// out each member who no longer has an active comment, in one
    /// transaction, keeping at most [`MAX_REFERENCES`]. A register already in
    /// line writes nothing. Returns whether it changed.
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

    /// The members this document mentions, by id, read from what it holds
    /// rather than from its register (FR-COLLAB-032): a `mention` element
    /// of rich text names one by its `user` attribute, a plain value of a
    /// map root by an object's `$user` string, however deep in the value (a
    /// property, a block, a field, or a section). Of the rich-text roots
    /// only the body ([`BODY_ROOT`]) and the labels ([`LABELS_ROOT`], an
    /// entry's label, FR-COLLAB-039) are read: a root stored before package 5 (`text:page-body`,
    /// `text:checklist:<id>`) holds the editor's old names and is read by
    /// nothing (DR-0068 (h)).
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
                // A field of a block the document holds; an entry's label,
                // and so its mentions, lie in the labels root (FR-COLLAB-039).
                let txn = self.doc.transact();
                for (key, value) in self.fields.iter(&txn) {
                    let yrs::Out::Any(value) = value else {
                        continue;
                    };
                    if split_field_key(key)
                        .is_some_and(|(id, _)| self.page_blocks.get(&txn, id).is_some())
                    {
                        mentioned_in_value(&value, &mut members);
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

    /// Brings the register in line with the members the document mentions
    /// (FR-COLLAB-032): registers each member it mentions and takes out each
    /// it no longer does, in one transaction, keeping at most
    /// [`MAX_REFERENCES`]. A register already in line writes nothing.
    /// Returns whether it changed.
    pub fn reconcile_mentions(&mut self) -> bool {
        let mentioned: BTreeSet<String> = self
            .mentioned_members()
            .into_iter()
            .take(MAX_REFERENCES)
            .collect();
        let mut txn = self.doc.transact_mut();
        // An entry whose value is not `true` tags nobody (`mentions`).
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
}

/// Adds to `members` every member a plain value names: an object's `$user`
/// string, at any depth. Walked with a stack, so a deep value cannot
/// exhaust the call stack.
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
