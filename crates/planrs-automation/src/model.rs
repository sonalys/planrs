mod flow;
mod rules_storage;

pub use flow::{
    FLOW_FIELD, FLOW_SCHEMA_VERSION, FlowNodeData, FlowUi, MAX_FLOW_EDGES, MAX_FLOW_JSON_BYTES,
    MAX_FLOW_NESTING_DEPTH, MAX_FLOW_NODES, MAX_UI_COORD, MAX_UI_NODE_KEY_BYTES, MAX_UI_NODES,
    MIN_UI_COORD, NodePosition, StoredFlowEdge, StoredFlowGraph, StoredFlowNode, UI_FIELD,
    flow_cycle_node_ids, sanitize_flow_graph, sanitize_flow_ui,
};
pub(crate) use rules_storage::{ConditionBoundError, read_rules, trace_meta_holds_nul};
pub use rules_storage::{
    ConditionExpr, FUNCTIONS_FIELD, MAX_ACTION_DEPTH, MAX_AUTOMATION_CONDITION_NODES,
    MAX_CONDITION_DEPTH, MAX_CONDITION_ITEMS, MAX_CONDITION_NODES, MAX_EXPANDED_ACTIONS,
    MAX_FUNCTIONS, MAX_RULE_CONDITION_NODES, MAX_RULES_JSON_DEPTH, NotificationLink, RULES_FIELD,
    Rule, RuleAction, RuleFunction, Target, TraceMeta, Unread, has_rules,
};

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::dsl::{Env, Type};
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
#[serde(rename_all = "snake_case")]
pub enum ConcurrencyPolicy {
    #[default]
    Single,
    Parallel,
    AbortPrevious,
}

impl ConcurrencyPolicy {
    #[must_use]
    pub const fn is_default(&self) -> bool {
        matches!(self, Self::Single)
    }
}
#[must_use]
pub fn read_concurrency(value: &serde_json::Value) -> ConcurrencyPolicy {
    value
        .get("concurrency")
        .and_then(|raw| serde_json::from_value(raw.clone()).ok())
        .unwrap_or_default()
}
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Automation {
    pub name: String,
    #[serde(default = "enabled")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "ConcurrencyPolicy::is_default")]
    pub concurrency: ConcurrencyPolicy,
    #[serde(default)]
    pub context: BTreeMap<String, Handle>,
    #[serde(default)]
    pub when: Vec<Trigger>,
    #[serde(default, rename = "if")]
    pub conditions: Vec<String>,
    #[serde(default)]
    pub then: Vec<Action>,
    #[serde(skip)]
    pub rules: Vec<Rule>,
    #[serde(skip)]
    pub functions: Vec<RuleFunction>,
    #[serde(skip)]
    pub page: String,
    #[serde(skip)]
    pub other_page_values: BTreeMap<String, Location>,
    #[serde(skip)]
    pub ui: Option<FlowUi>,
    #[serde(skip)]
    pub flow: Option<StoredFlowGraph>,
}

pub(super) const fn enabled() -> bool {
    true
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ValueType {
    String,
    Url,
    Reference,
    User,
    Integer,
    Float,
    Boolean,
    Date,
    List,
    Dict,
    Coordinates,
    Color,
}

impl ValueType {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::String => "string",
            Self::Url => "url",
            Self::Reference => "reference",
            Self::User => "user",
            Self::Integer => "integer",
            Self::Float => "float",
            Self::Boolean => "boolean",
            Self::Date => "date",
            Self::List => "list",
            Self::Dict => "dict",
            Self::Coordinates => "coordinates",
            Self::Color => "color",
        }
    }
}
pub const ENTRY_FIELDS: [&str; 3] = ["checked", "label", "indent"];
pub const MAX_COMMENT_BODY_CHARS: usize = 4_000;
pub const MAX_COMMENT_HTML_CHARS: usize = 32_000;
pub const COMMENT_SLOT_FIELDS: [&str; 13] = [
    "_comment_id",
    "author",
    "body",
    "created_at",
    "edited_at",
    "resolved",
    "reply_to",
    "likes",
    "dislikes",
    "like_count",
    "dislike_count",
    "reactions",
    "reaction_count",
];
pub const COMMENT_WRITABLE_FIELDS: [&str; 1] = ["resolved"];
pub const POLL_SLOT_FIELDS: [&str; 8] = [
    "question",
    "multiple",
    "deadline",
    "closed",
    "total_votes",
    "voter_count",
    "voters",
    "options",
];
pub const POLL_WRITABLE_FIELDS: [&str; 1] = ["closed"];
pub const RECURRING_TASK_SLOT_FIELDS: [&str; 17] = [
    "_task_id",
    "_recurring_block_id",
    "title",
    "status",
    "assignee",
    "next_assignee",
    "due_at",
    "completed_count",
    "last_completed_by",
    "last_completed_at",
    "schedule",
    "schedule_mode",
    "rotation_mode",
    "pool_mode",
    "assignees",
    "rotate_after",
    "history",
];
pub const RECURRING_TASK_WRITABLE_FIELDS: [&str; 7] = [
    "title",
    "schedule",
    "schedule_mode",
    "rotation_mode",
    "pool_mode",
    "assignees",
    "rotate_after",
];
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlockEventKind {
    CommentAdded,
    ReplyAdded,
    ReactionAdded,
    ReactionRemoved,
    LikeAdded,
    LikeRemoved,
    DislikeAdded,
    DislikeRemoved,
    VoteAdded,
    VoteRemoved,
    Closed,
    TaskCompleted,
}

impl BlockEventKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CommentAdded => "comment_added",
            Self::ReplyAdded => "reply_added",
            Self::ReactionAdded => "reaction_added",
            Self::ReactionRemoved => "reaction_removed",
            Self::LikeAdded => "like_added",
            Self::LikeRemoved => "like_removed",
            Self::DislikeAdded => "dislike_added",
            Self::DislikeRemoved => "dislike_removed",
            Self::VoteAdded => "vote_added",
            Self::VoteRemoved => "vote_removed",
            Self::Closed => "closed",
            Self::TaskCompleted => "task_completed",
        }
    }
    #[must_use]
    pub const fn trigger_kind(self) -> &'static str {
        match self {
            Self::CommentAdded => "comments.comment_added",
            Self::ReplyAdded => "comments.reply_added",
            Self::ReactionAdded => "comments.reaction_added",
            Self::ReactionRemoved => "comments.reaction_removed",
            Self::LikeAdded => "comments.like_added",
            Self::LikeRemoved => "comments.like_removed",
            Self::DislikeAdded => "comments.dislike_added",
            Self::DislikeRemoved => "comments.dislike_removed",
            Self::VoteAdded => "poll.vote_added",
            Self::VoteRemoved => "poll.vote_removed",
            Self::Closed => "poll.closed",
            Self::TaskCompleted => "recurring.task_completed",
        }
    }
    #[must_use]
    pub fn from_trigger_kind(kind: &str) -> Option<Self> {
        match kind {
            "comments.comment_added" => Some(Self::CommentAdded),
            "comments.reply_added" => Some(Self::ReplyAdded),
            "comments.reaction_added" => Some(Self::ReactionAdded),
            "comments.reaction_removed" => Some(Self::ReactionRemoved),
            "comments.like_added" => Some(Self::LikeAdded),
            "comments.like_removed" => Some(Self::LikeRemoved),
            "comments.dislike_added" => Some(Self::DislikeAdded),
            "comments.dislike_removed" => Some(Self::DislikeRemoved),
            "poll.vote_added" => Some(Self::VoteAdded),
            "poll.vote_removed" => Some(Self::VoteRemoved),
            "poll.closed" => Some(Self::Closed),
            "recurring.task_completed" => Some(Self::TaskCompleted),
            _ => None,
        }
    }
    #[must_use]
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "comment_added" => Some(Self::CommentAdded),
            "reply_added" => Some(Self::ReplyAdded),
            "reaction_added" => Some(Self::ReactionAdded),
            "reaction_removed" => Some(Self::ReactionRemoved),
            "like_added" => Some(Self::LikeAdded),
            "like_removed" => Some(Self::LikeRemoved),
            "dislike_added" => Some(Self::DislikeAdded),
            "dislike_removed" => Some(Self::DislikeRemoved),
            "vote_added" => Some(Self::VoteAdded),
            "vote_removed" => Some(Self::VoteRemoved),
            "closed" => Some(Self::Closed),
            "task_completed" => Some(Self::TaskCompleted),
            _ => None,
        }
    }
    #[must_use]
    pub const fn is_comments_event(self) -> bool {
        matches!(
            self,
            Self::CommentAdded
                | Self::ReplyAdded
                | Self::ReactionAdded
                | Self::ReactionRemoved
                | Self::LikeAdded
                | Self::LikeRemoved
                | Self::DislikeAdded
                | Self::DislikeRemoved
        )
    }
    #[must_use]
    pub const fn is_poll_event(self) -> bool {
        matches!(self, Self::VoteAdded | Self::VoteRemoved | Self::Closed)
    }
    #[must_use]
    pub const fn is_recurring_event(self) -> bool {
        matches!(self, Self::TaskCompleted)
    }
    #[must_use]
    pub const fn display_label(self) -> &'static str {
        match self {
            Self::CommentAdded => "comment added",
            Self::ReplyAdded => "reply added",
            Self::ReactionAdded => "reaction, like, or dislike added",
            Self::ReactionRemoved => "reaction, like, or dislike removed",
            Self::LikeAdded => "like added",
            Self::LikeRemoved => "like removed",
            Self::DislikeAdded => "dislike added",
            Self::DislikeRemoved => "dislike removed",
            Self::VoteAdded => "vote added",
            Self::VoteRemoved => "vote removed",
            Self::Closed => "closed",
            Self::TaskCompleted => "task completed",
        }
    }
    #[must_use]
    pub fn payload_type(self) -> Type {
        let mut fields = BTreeMap::new();
        match self {
            Self::CommentAdded | Self::ReplyAdded => {
                fields.insert("kind".to_owned(), Type::String);
                fields.insert("block_id".to_owned(), Type::String);
                fields.insert("comment_id".to_owned(), Type::String);
                fields.insert("thread_id".to_owned(), Type::String);
                fields.insert("reply_to".to_owned(), Type::String);
                fields.insert("author".to_owned(), Type::User);
                fields.insert("body".to_owned(), Type::String);
                fields.insert("created_at".to_owned(), Type::String);
                fields.insert("resolved".to_owned(), Type::Boolean);
            }
            Self::ReactionAdded
            | Self::ReactionRemoved
            | Self::LikeAdded
            | Self::LikeRemoved
            | Self::DislikeAdded
            | Self::DislikeRemoved => {
                fields.insert("kind".to_owned(), Type::String);
                fields.insert("action".to_owned(), Type::String);
                fields.insert("emoji".to_owned(), Type::String);
                fields.insert("user".to_owned(), Type::User);
                fields.insert("block_id".to_owned(), Type::String);
                fields.insert("comment_id".to_owned(), Type::String);
                fields.insert("thread_id".to_owned(), Type::String);
                fields.insert("reply_to".to_owned(), Type::String);
                fields.insert("comment_author".to_owned(), Type::User);
                fields.insert("comment_body".to_owned(), Type::String);
                fields.insert("like_count".to_owned(), Type::Integer);
                fields.insert("dislike_count".to_owned(), Type::Integer);
                fields.insert("reaction_count".to_owned(), Type::Integer);
            }
            Self::VoteAdded | Self::VoteRemoved => {
                fields.insert("kind".to_owned(), Type::String);
                fields.insert("action".to_owned(), Type::String);
                fields.insert("block_id".to_owned(), Type::String);
                fields.insert("question".to_owned(), Type::String);
                fields.insert("option_id".to_owned(), Type::String);
                fields.insert("option_label".to_owned(), Type::String);
                fields.insert("voter".to_owned(), Type::User);
                fields.insert("option_votes".to_owned(), Type::Integer);
                fields.insert("total_votes".to_owned(), Type::Integer);
                fields.insert("voter_count".to_owned(), Type::Integer);
            }
            Self::Closed => return poll_deadline_payload_type(),
            Self::TaskCompleted => {
                fields.insert("kind".to_owned(), Type::String);
                fields.insert("block_id".to_owned(), Type::String);
                fields.insert("task_id".to_owned(), Type::String);
                fields.insert("task_title".to_owned(), Type::String);
                fields.insert("count".to_owned(), Type::Integer);
                fields.insert("completed_by".to_owned(), Type::User);
                fields.insert("completed_at".to_owned(), Type::String);
                fields.insert("was_assigned_to".to_owned(), Type::User);
                fields.insert("assignee".to_owned(), Type::User);
                fields.insert("next_assignee".to_owned(), Type::User);
                fields.insert("due_at".to_owned(), Type::String);
                fields.insert("status".to_owned(), Type::String);
                fields.insert("history".to_owned(), Type::list(Some(Type::Dict)));
            }
        }
        Type::Record { fields }
    }
}
#[must_use]
pub fn recurring_due_payload_type() -> Type {
    let mut fields = BTreeMap::new();
    fields.insert("kind".to_owned(), Type::String);
    fields.insert("block_id".to_owned(), Type::String);
    fields.insert("task_id".to_owned(), Type::String);
    fields.insert("task_title".to_owned(), Type::String);
    fields.insert("assignee".to_owned(), Type::User);
    fields.insert("next_assignee".to_owned(), Type::User);
    fields.insert("due_at".to_owned(), Type::String);
    fields.insert("status".to_owned(), Type::String);
    fields.insert("completed_count".to_owned(), Type::Integer);
    fields.insert("last_completed_by".to_owned(), Type::User);
    fields.insert("last_completed_at".to_owned(), Type::String);
    fields.insert("history".to_owned(), Type::list(Some(Type::Dict)));
    Type::Record { fields }
}
#[must_use]
pub fn poll_deadline_payload_type() -> Type {
    let mut fields = BTreeMap::new();
    fields.insert("kind".to_owned(), Type::String);
    fields.insert("block_id".to_owned(), Type::String);
    fields.insert("question".to_owned(), Type::String);
    fields.insert("closed".to_owned(), Type::Boolean);
    fields.insert("deadline".to_owned(), Type::String);
    fields.insert("total_votes".to_owned(), Type::Integer);
    fields.insert("voter_count".to_owned(), Type::Integer);
    fields.insert("voters".to_owned(), Type::list(Some(Type::User)));
    fields.insert("options".to_owned(), Type::list(Some(Type::Dict)));
    Type::Record { fields }
}
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Slot {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block: Option<String>,
    #[serde(default, rename = "type", skip_serializing_if = "Option::is_none")]
    pub value_type: Option<ValueType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_type: Option<ValueType>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub path: Vec<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub typed: bool,
}

impl Slot {
    #[must_use]
    pub fn location(&self) -> Location {
        let id = |id: &Option<String>| {
            id.as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
        };
        Location {
            list: None,
            document: id(&self.document),
            block: self.block.clone().filter(|block| !block.trim().is_empty()),
            property: self.name.trim().to_owned(),
            path: self.path.clone(),
        }
    }
    #[must_use]
    pub fn is_block_field(&self) -> bool {
        self.block.is_some()
    }
    #[must_use]
    pub fn is_entry_field(&self) -> bool {
        self.is_block_field() && !self.typed && ENTRY_FIELDS.contains(&self.name.trim())
    }
    #[must_use]
    pub fn is_bare_block_field(&self) -> bool {
        let name = self.name.trim();
        self.is_block_field()
            && !self.typed
            && (ENTRY_FIELDS.contains(&name)
                || COMMENT_SLOT_FIELDS.contains(&name)
                || POLL_SLOT_FIELDS.contains(&name)
                || RECURRING_TASK_SLOT_FIELDS.contains(&name))
    }
    #[must_use]
    pub fn is_typed_cell(&self) -> bool {
        self.is_block_field() && (self.typed || !self.is_bare_block_field())
    }
    #[must_use]
    pub fn ty(&self) -> Type {
        self.value_type
            .map_or(Type::Any, |value_type| Type::of(value_type, self.item_type))
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Handle {
    Property {
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        document: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        block: Option<String>,
        #[serde(default, rename = "type", skip_serializing_if = "Option::is_none")]
        value_type: Option<ValueType>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        item_type: Option<ValueType>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        path: Vec<String>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        typed: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<serde_json::Value>,
    },
    Object {
        fields: BTreeMap<String, Slot>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<serde_json::Value>,
    },
    List {
        block: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        in_page: bool,
        fields: BTreeMap<String, Slot>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<serde_json::Value>,
    },
}
pub type Members = BTreeMap<String, Vec<BTreeMap<String, Slot>>>;
pub const MAX_MEMBERS: usize = 1_000;
pub const BLOCK_KEYS: [&str; 4] = ["id", "type", "parent", "page"];
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Location {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block: Option<String>,
    pub property: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub path: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub list: Option<String>,
}

impl Location {
    #[must_use]
    pub const fn property(document: Option<String>, property: String) -> Self {
        Self {
            document,
            block: None,
            property,
            path: Vec::new(),
            list: None,
        }
    }
    #[must_use]
    pub const fn field(block: String, field: String) -> Self {
        Self {
            document: None,
            block: Some(block),
            property: field,
            path: Vec::new(),
            list: None,
        }
    }
    #[must_use]
    pub fn whole(&self) -> Self {
        Self {
            path: Vec::new(),
            ..self.clone()
        }
    }
    #[must_use]
    pub fn overlaps(&self, other: &Self) -> bool {
        let same_place = match (&self.list, &other.list) {
            (Some(mine), Some(theirs)) => mine == theirs,
            (Some(_), None) => other.document.is_some() || other.block.is_some(),
            (None, Some(_)) => self.document.is_some() || self.block.is_some(),
            (None, None) => self.document == other.document && self.block == other.block,
        };
        same_place
            && self.property == other.property
            && self
                .path
                .iter()
                .zip(&other.path)
                .all(|(mine, theirs)| mine == theirs)
    }
    #[must_use]
    pub fn label(&self) -> String {
        std::iter::once(self.property.as_str())
            .chain(self.path.iter().map(String::as_str))
            .collect::<Vec<_>>()
            .join(" › ")
    }
}

impl Automation {
    #[must_use]
    pub fn location_label(&self, location: &Location) -> String {
        let with_path = |head: &str| {
            std::iter::once(head)
                .chain(location.path.iter().map(String::as_str))
                .collect::<Vec<_>>()
                .join(" › ")
        };
        if location.block.is_some() || location.list.is_some() {
            let mut list_fallback: Option<String> = None;
            for handle in self.context.values() {
                match handle {
                    Handle::Property {
                        document,
                        block,
                        name,
                        typed,
                        ..
                    } if *document == location.document
                        && *block == location.block
                        && *name == location.property =>
                    {
                        if let Some(label) = handle.label().filter(|label| !label.is_empty()) {
                            return with_path(label);
                        }
                        if *typed || handle.source_kind() == Some("cell") {
                            return with_path("Column");
                        }
                    }
                    Handle::Object { fields, source, .. } => {
                        if let Some((field_key, slot)) = fields.iter().find(|(_, slot)| {
                            slot.block == location.block && slot.name == location.property
                        }) {
                            if let Some(label) = source
                                .as_ref()
                                .and_then(|s| s.get("fields"))
                                .and_then(|f| f.get(field_key))
                                .and_then(serde_json::Value::as_str)
                                .filter(|label| !label.is_empty())
                            {
                                return with_path(label);
                            }
                            if slot.typed
                                || handle.source_kind() == Some("row")
                                || field_key.starts_with("v_col_")
                            {
                                return with_path("Column");
                            }
                        }
                    }
                    Handle::List { block, .. }
                        if location.list.as_deref() == Some(block.trim())
                            && location.property.is_empty() =>
                    {
                        if let Some(label) = handle.label().filter(|label| !label.is_empty()) {
                            return with_path(label);
                        }
                        return with_path(if handle.is_checklist_in_page() {
                            "Checklist"
                        } else if handle.is_comments_in_page() {
                            "Comments"
                        } else if handle.is_recurring_in_page() {
                            "Recurring tasks"
                        } else if handle.is_table_in_page() {
                            "Table"
                        } else {
                            "List"
                        });
                    }
                    Handle::List {
                        block,
                        fields,
                        source,
                        ..
                    } if location.list.as_deref() == Some(block.trim())
                        || (location.list.is_none() && location.block.is_some()) =>
                    {
                        if let Some((field_key, slot)) = fields
                            .iter()
                            .find(|(_, slot)| slot.name == location.property)
                        {
                            let candidate = source
                                .as_ref()
                                .and_then(|s| s.get("fields"))
                                .and_then(|f| f.get(field_key))
                                .and_then(serde_json::Value::as_str)
                                .filter(|label| !label.is_empty())
                                .map(&with_path)
                                .or_else(|| {
                                    (slot.typed
                                        || handle.source_kind() == Some("table")
                                        || field_key.starts_with("v_col_"))
                                    .then(|| with_path("Column"))
                                });
                            if location.list.as_deref() == Some(block.trim()) {
                                if let Some(label) = candidate {
                                    return label;
                                }
                            } else if list_fallback.is_none() {
                                list_fallback = candidate;
                            }
                        }
                    }
                    _ => {}
                }
            }
            if let Some(label) = list_fallback {
                return label;
            }
        }
        location.label()
    }
}

impl Handle {
    #[must_use]
    pub fn slots(&self) -> Vec<(Option<&str>, Slot)> {
        match self {
            Self::Property {
                name,
                document,
                block,
                value_type,
                item_type,
                path,
                typed,
                ..
            } => vec![(
                None,
                Slot {
                    name: name.clone(),
                    document: document.clone(),
                    block: block.clone(),
                    value_type: *value_type,
                    item_type: *item_type,
                    path: path.clone(),
                    typed: *typed,
                },
            )],
            Self::Object { fields, .. } => fields
                .iter()
                .map(|(name, slot)| (Some(name.as_str()), slot.clone()))
                .collect(),
            Self::List { .. } => Vec::new(),
        }
    }
    #[must_use]
    pub fn slot(&self, field: Option<&str>) -> Option<Slot> {
        self.slots()
            .into_iter()
            .find_map(|(name, slot)| (name == field).then_some(slot))
    }
    #[must_use]
    pub fn ty(&self) -> Type {
        match self {
            Self::Property { .. } => self.slot(None).map_or(Type::Any, |slot| slot.ty()),
            Self::Object { fields, .. } => Type::Record {
                fields: fields
                    .iter()
                    .map(|(name, slot)| (name.clone(), slot.ty()))
                    .collect(),
            },
            Self::List { fields, .. } => Type::List {
                item: Some(Box::new(Type::Record {
                    fields: fields
                        .iter()
                        .map(|(name, slot)| (name.clone(), slot.ty()))
                        .collect(),
                })),
                unordered: self.is_table_in_page()
                    || self.source_kind() == Some("table")
                    || fields
                        .keys()
                        .any(|key| crate::dsl::column_chip(key).is_some()),
            },
        }
    }
    #[must_use]
    pub fn label(&self) -> Option<&str> {
        let (Self::Property { source, .. }
        | Self::Object { source, .. }
        | Self::List { source, .. }) = self;
        source.as_ref()?.get("label")?.as_str()
    }
    #[must_use]
    pub fn source_kind(&self) -> Option<&str> {
        let (Self::Property { source, .. }
        | Self::Object { source, .. }
        | Self::List { source, .. }) = self;
        source.as_ref()?.get("kind")?.as_str()
    }
    #[must_use]
    pub fn list_locations(&self, field: Option<&str>) -> Option<Vec<Location>> {
        let Self::List { block, fields, .. } = self else {
            return None;
        };
        let place = |slot: &Slot| Location {
            list: Some(block.trim().to_owned()),
            document: None,
            block: None,
            ..slot.location()
        };
        match field {
            None => Some(fields.values().map(place).collect()),
            Some(field) => fields.get(field).map(|slot| vec![place(slot)]),
        }
    }
    #[must_use]
    pub fn members_location(&self) -> Option<Location> {
        let Self::List { block, .. } = self else {
            return None;
        };
        Some(Location {
            list: Some(block.trim().to_owned()),
            ..Location::property(None, String::new())
        })
    }
    #[must_use]
    pub const fn is_list_in_page(&self) -> bool {
        matches!(self, Self::List { in_page: true, .. })
    }
    #[must_use]
    pub fn is_checklist_in_page(&self) -> bool {
        matches!(
            self,
            Self::List {
                in_page: true,
                fields,
                ..
            } if fields.get("label").is_some_and(|slot| !slot.typed)
                && fields.get("checked").is_some_and(|slot| !slot.typed)
        )
    }
    #[must_use]
    pub fn checklist_block(&self) -> Option<&str> {
        if !self.is_checklist_in_page() {
            return None;
        }
        let Self::List { block, .. } = self else {
            return None;
        };
        let id = block.trim();
        (!id.is_empty()).then_some(id)
    }
    #[must_use]
    pub fn is_table_in_page(&self) -> bool {
        matches!(
            self,
            Self::List {
                in_page: true,
                fields,
                ..
            } if !self.is_checklist_in_page()
                && (self.source_kind() == Some("table")
                    || fields.values().any(|slot| slot.typed))
        )
    }
    #[must_use]
    pub fn table_block(&self) -> Option<&str> {
        if !self.is_table_in_page() {
            return None;
        }
        let Self::List { block, .. } = self else {
            return None;
        };
        let id = block.trim();
        (!id.is_empty()).then_some(id)
    }
    #[must_use]
    pub fn is_comments_in_page(&self) -> bool {
        matches!(self, Self::List { in_page: true, .. }) && self.source_kind() == Some("comments")
    }
    #[must_use]
    pub fn comments_block(&self) -> Option<&str> {
        if !self.is_comments_in_page() {
            return None;
        }
        let Self::List { block, .. } = self else {
            return None;
        };
        let id = block.trim();
        (!id.is_empty()).then_some(id)
    }
    #[must_use]
    pub fn is_poll_in_page(&self) -> bool {
        matches!(self, Self::Object { .. }) && self.source_kind() == Some("poll")
    }
    #[must_use]
    pub fn is_poll_field_in_page(&self) -> bool {
        matches!(self, Self::Property { block: Some(_), .. })
            && self.source_kind() == Some("poll_field")
    }
    #[must_use]
    pub fn poll_block(&self) -> Option<&str> {
        match self {
            Self::Object { fields, source } if self.source_kind() == Some("poll") => source
                .as_ref()
                .and_then(|s| s.get("block"))
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .or_else(|| {
                    fields
                        .values()
                        .find_map(|slot| slot.block.as_deref().map(str::trim))
                        .filter(|id| !id.is_empty())
                }),
            Self::Property {
                block: Some(block), ..
            } if self.source_kind() == Some("poll_field") => {
                let id = block.trim();
                (!id.is_empty()).then_some(id)
            }
            _ => None,
        }
    }
    #[must_use]
    pub fn is_writable_poll_closed(&self) -> bool {
        matches!(
            self,
            Self::Property {
                name,
                block: Some(_),
                ..
            } if self.source_kind() == Some("poll_field")
                && POLL_WRITABLE_FIELDS.contains(&name.trim())
        )
    }
    #[must_use]
    pub fn is_recurring_in_page(&self) -> bool {
        matches!(self, Self::List { in_page: true, .. } if self.source_kind() == Some("recurring"))
    }
    #[must_use]
    pub fn recurring_block(&self) -> Option<&str> {
        if !self.is_recurring_in_page() {
            return None;
        }
        match self {
            Self::List { block, .. } => {
                let id = block.trim();
                (!id.is_empty()).then_some(id)
            }
            _ => None,
        }
    }
    #[must_use]
    pub fn is_recurring_task_in_page(&self) -> bool {
        matches!(self, Self::Object { .. } if self.source_kind() == Some("recurring_task"))
    }
    #[must_use]
    pub fn is_recurring_task_field_in_page(&self) -> bool {
        matches!(self, Self::Property { block: Some(_), .. } if self.source_kind() == Some("recurring_task_field"))
    }
    #[must_use]
    pub fn is_writable_recurring_task_field(&self) -> bool {
        matches!(
            self,
            Self::Property {
                name,
                block: Some(_),
                ..
            } if self.source_kind() == Some("recurring_task_field")
                && RECURRING_TASK_WRITABLE_FIELDS.contains(&name.trim())
        )
    }
    #[must_use]
    pub fn recurring_task_block(&self) -> Option<&str> {
        match self {
            Self::Object { fields, source } if self.source_kind() == Some("recurring_task") => {
                source
                    .as_ref()
                    .and_then(|s| s.get("block"))
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                    .or_else(|| {
                        fields
                            .values()
                            .find_map(|slot| slot.block.as_deref().map(str::trim))
                            .filter(|id| !id.is_empty())
                    })
            }
            Self::Property {
                block: Some(block), ..
            } if self.source_kind() == Some("recurring_task_field") => {
                let id = block.trim();
                (!id.is_empty()).then_some(id)
            }
            _ => None,
        }
    }
    #[must_use]
    pub fn recurring_target_block(&self) -> Option<&str> {
        self.recurring_block()
            .or_else(|| self.recurring_task_block())
    }
    #[must_use]
    pub fn trigger_block_type(&self) -> Option<&str> {
        let kind = self.source_kind()?;
        crate::triggers::TriggerRegistry::global()
            .provider(kind)
            .map(crate::triggers::TriggerProvider::block_type)
    }
    #[must_use]
    pub fn trigger_block_id(&self) -> Option<&str> {
        match self {
            Self::List {
                block,
                in_page: true,
                ..
            }
            | Self::Property {
                block: Some(block), ..
            } => {
                let id = block.trim();
                (!id.is_empty()).then_some(id)
            }
            Self::Object { fields, source } => source
                .as_ref()
                .and_then(|s| s.get("block"))
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .or_else(|| {
                    fields
                        .values()
                        .find_map(|slot| slot.block.as_deref().map(str::trim))
                        .filter(|id| !id.is_empty())
                }),
            _ => None,
        }
    }
    #[must_use]
    pub fn trigger_match_scope(&self) -> crate::triggers::TriggerMatchScope {
        let Some(block_type) = self.trigger_block_type() else {
            return crate::triggers::TriggerMatchScope::Exact;
        };
        let Some(desc) = crate::triggers::TriggerRegistry::global()
            .catalog()
            .block(block_type)
        else {
            return crate::triggers::TriggerMatchScope::Exact;
        };
        match desc.subscription_scope {
            crate::triggers::SubscriptionScope::Exact => crate::triggers::TriggerMatchScope::Exact,
            crate::triggers::SubscriptionScope::Children { .. } => {
                crate::triggers::TriggerMatchScope::Children
            }
        }
    }
}
#[must_use]
pub fn split_path(path: &str) -> (&str, Option<&str>) {
    match path.split_once('.') {
        Some((name, field)) => (name.trim(), Some(field.trim())),
        None => (path.trim(), None),
    }
}

impl Automation {
    #[must_use]
    pub fn slots_at(&self, path: &str) -> Option<Vec<Slot>> {
        let (name, field) = split_path(path);
        let handle = self.context.get(name)?;
        match (handle, field) {
            (Handle::Object { fields, .. }, None) => Some(fields.values().cloned().collect()),
            (Handle::Property { .. }, Some(keys))
                if !self.rules.is_empty() || !self.functions.is_empty() =>
            {
                handle.slot(None).map(|mut slot| {
                    slot.path.extend(keys.split('.').map(str::to_owned));
                    vec![slot]
                })
            }
            _ => handle.slot(field).map(|slot| vec![slot]),
        }
    }
    #[must_use]
    pub fn slot_at(&self, path: &str) -> Option<Slot> {
        let (name, field) = split_path(path);
        self.context.get(name)?.slot(field)
    }
    #[must_use]
    pub fn env(&self) -> Env {
        let mut env: Env = self
            .context
            .iter()
            .map(|(name, handle)| (name.clone(), handle.ty()))
            .collect();
        let old = Type::Record {
            fields: env.clone(),
        };
        env.insert("old".to_owned(), old);
        env
    }
    #[must_use]
    pub fn uses_other_documents(&self) -> bool {
        !self.other_page_values.is_empty()
            || self.context.values().any(|handle| {
                matches!(handle, Handle::List { in_page: false, .. })
                    || handle
                        .slots()
                        .iter()
                        .any(|(_, slot)| slot.location().document.is_some())
            })
    }
    #[must_use]
    pub fn locations_at(&self, path: &str) -> Option<Vec<Location>> {
        let (name, field) = split_path(path);
        let handle = self.context.get(name)?;
        if let Some(locations) = handle.list_locations(field) {
            return Some(locations);
        }
        self.slots_at(path)
            .map(|slots| slots.iter().map(Slot::location).collect())
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Trigger {
    Changed {
        handle: String,
    },
    Added {
        handle: String,
    },
    Removed {
        handle: String,
    },
    Schedule(crate::schedule::Schedule),
    Plugin {
        installation_id: String,
        trigger: String,
        args: Vec<String>,
    },
    BlockTrigger {
        handle: String,
        #[serde(default, skip_serializing_if = "String::is_empty")]
        block: String,
        trigger_kind: String,
        #[serde(default, skip_serializing_if = "String::is_empty")]
        slot_key: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        args: Vec<String>,
    },
}

impl<'de> Deserialize<'de> for Trigger {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
        enum RawTrigger {
            Changed {
                handle: String,
            },
            Added {
                handle: String,
            },
            Removed {
                handle: String,
            },
            Schedule(crate::schedule::Schedule),
            Plugin {
                installation_id: String,
                trigger: String,
                args: Vec<String>,
            },
            BlockTrigger {
                handle: String,
                #[serde(default)]
                block: String,
                trigger_kind: String,
                #[serde(default)]
                slot_key: String,
                #[serde(default)]
                args: Vec<String>,
            },
            BlockEvent {
                handle: String,
                event: BlockEventKind,
            },
            PollDeadline {
                handle: String,
                block: String,
            },
            RecurringDue {
                handle: String,
                block: String,
            },
        }
        match RawTrigger::deserialize(deserializer)? {
            RawTrigger::Changed { handle } => Ok(Self::Changed { handle }),
            RawTrigger::Added { handle } => Ok(Self::Added { handle }),
            RawTrigger::Removed { handle } => Ok(Self::Removed { handle }),
            RawTrigger::Schedule(schedule) => Ok(Self::Schedule(schedule)),
            RawTrigger::Plugin {
                installation_id,
                trigger,
                args,
            } => Ok(Self::Plugin {
                installation_id,
                trigger,
                args,
            }),
            RawTrigger::BlockTrigger {
                handle,
                block,
                trigger_kind,
                slot_key,
                args,
            } => Ok(Self::BlockTrigger {
                handle,
                block,
                trigger_kind,
                slot_key,
                args,
            }),
            RawTrigger::BlockEvent { handle, event } => {
                let block = match crate::dsl::value_chip(&handle) {
                    Some(crate::dsl::Address {
                        at: crate::dsl::At::Block { block },
                        ..
                    }) => block,
                    _ => String::new(),
                };
                Ok(Self::BlockTrigger {
                    handle,
                    block,
                    trigger_kind: event.trigger_kind().to_owned(),
                    slot_key: String::new(),
                    args: Vec::new(),
                })
            }
            RawTrigger::PollDeadline { handle, block } => Ok(Self::BlockTrigger {
                handle,
                block,
                trigger_kind: crate::triggers::providers::poll::POLL_DEADLINE_KIND.to_owned(),
                slot_key: String::new(),
                args: Vec::new(),
            }),
            RawTrigger::RecurringDue { handle, block } => Ok(Self::BlockTrigger {
                handle,
                block,
                trigger_kind: crate::triggers::providers::recurring::RECURRING_TASK_DUE_KIND
                    .to_owned(),
                slot_key: String::new(),
                args: Vec::new(),
            }),
        }
    }
}

impl Trigger {
    #[must_use]
    pub fn runs_on_device(&self) -> bool {
        match self {
            Self::Changed { .. } | Self::Added { .. } | Self::Removed { .. } => true,
            Self::Schedule(_) | Self::Plugin { .. } => false,
            Self::BlockTrigger { trigger_kind, .. } => crate::triggers::TriggerRegistry::global()
                .find_by_trigger_kind(trigger_kind)
                .is_some_and(|(_, desc)| desc.locality.runs_on_device()),
        }
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    Set {
        handle: String,
        value: String,
    },
    Append {
        handle: String,
        value: String,
    },
    ForEach {
        list: String,
        item: String,
        then: Vec<Self>,
    },
    Call {
        value: String,
        #[serde(default, rename = "as", skip_serializing_if = "Option::is_none")]
        name: Option<String>,
    },
}

impl Action {
    #[must_use]
    pub fn handle(&self) -> Option<&str> {
        match self {
            Self::Set { handle, .. } | Self::Append { handle, .. } => Some(handle),
            Self::ForEach { .. } | Self::Call { .. } => None,
        }
    }
    #[must_use]
    pub fn value(&self) -> Option<&str> {
        match self {
            Self::Set { value, .. } | Self::Append { value, .. } => Some(value),
            Self::ForEach { .. } | Self::Call { .. } => None,
        }
    }
    pub(crate) fn texts(&self) -> Vec<&str> {
        match self {
            Self::Set { handle, value } | Self::Append { handle, value } => vec![handle, value],
            Self::ForEach { list, item, then } => [list.as_str(), item.as_str()]
                .into_iter()
                .chain(then.iter().flat_map(Self::texts))
                .collect(),
            Self::Call { value, name } => std::iter::once(value.as_str())
                .chain(name.as_deref())
                .collect(),
        }
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(tag = "part", content = "index", rename_all = "snake_case")]
pub enum Part {
    Definition,
    Context(usize),
    Header,
    Trigger(usize),
    Condition(usize),
    Action(usize),
}
