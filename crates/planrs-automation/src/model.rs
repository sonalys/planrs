//! What an automation is (DR-0062): a name, the values it reads (its
//! context), when it runs, the conditions that must hold, and what it
//! writes. Stored as one plain value of a document's `map:automations`
//! register, keyed by the automation's id.

mod flow;
mod rules_storage;

pub use flow::{
    FLOW_FIELD, FLOW_SCHEMA_VERSION, FlowNodeData, FlowUi, MAX_FLOW_EDGES, MAX_FLOW_JSON_BYTES,
    MAX_FLOW_NESTING_DEPTH, MAX_FLOW_NODES, MAX_UI_COORD, MAX_UI_NODE_KEY_BYTES, MAX_UI_NODES,
    MIN_UI_COORD, NodePosition, StoredFlowEdge, StoredFlowGraph, StoredFlowNode, UI_FIELD,
};
pub use rules_storage::{
    ConditionExpr, FUNCTIONS_FIELD, MAX_ACTION_DEPTH, MAX_CONDITION_DEPTH, MAX_CONDITION_ITEMS,
    MAX_EXPANDED_ACTIONS, MAX_FUNCTIONS, RULES_FIELD, Rule, RuleAction, RuleFunction, Target,
    TraceMeta, Unread, has_rules,
};
pub(crate) use rules_storage::{read_rules, trace_meta_holds_nul};

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::dsl::{Env, Type};

/// Execution parallelism policy for overlapping triggers of one automation
/// (`FR-AUTO-274`, DR-0091).
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
#[serde(rename_all = "snake_case")]
pub enum ConcurrencyPolicy {
    /// Limit to 1 execution at a time; overlapping triggers queue FIFO sequentially.
    #[default]
    Single,
    /// Allow overlapping executions to run concurrently.
    Parallel,
    /// Abort any in-flight execution of this automation before running the new one.
    AbortPrevious,
}

impl ConcurrencyPolicy {
    #[must_use]
    pub const fn is_default(&self) -> bool {
        matches!(self, Self::Single)
    }
}

/// Reads an automation's `concurrency` policy from stored JSON, defaulting to
/// [`ConcurrencyPolicy::Single`] when omitted (`FR-AUTO-274`).
#[must_use]
pub fn read_concurrency(value: &serde_json::Value) -> ConcurrencyPolicy {
    value
        .get("concurrency")
        .and_then(|raw| serde_json::from_value(raw.clone()).ok())
        .unwrap_or_default()
}

/// One automation: WHEN any trigger fires, IF every condition holds, THEN
/// every action runs, in order.
/// Unknown fields are refused here and in every part, so an automation a
/// newer client wrote is never run half understood (FR-AUTO-002).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Automation {
    /// What people call it.
    pub name: String,
    /// A disabled automation is kept but never runs.
    #[serde(default = "enabled")]
    pub enabled: bool,
    /// How overlapping executions of this automation coordinate (`FR-AUTO-274`).
    #[serde(default, skip_serializing_if = "ConcurrencyPolicy::is_default")]
    pub concurrency: ConcurrencyPolicy,
    /// The values the automation reads and writes, by the name its
    /// expressions use: its scope.
    #[serde(default)]
    pub context: BTreeMap<String, Handle>,
    /// WHEN: any of these runs it.
    #[serde(default)]
    pub when: Vec<Trigger>,
    /// IF: Rhai expressions that must all be `true`.
    #[serde(default, rename = "if")]
    pub conditions: Vec<String>,
    /// THEN: what it writes, in order.
    #[serde(default)]
    pub then: Vec<Action>,
    /// Its rules, when it is stored with them (stored shape 2, DR-0071
    /// decision 1, DR-0074 decision 8); empty for one stored with WHEN,
    /// IF, and THEN (shape 1). For one with rules, `context` and `when`
    /// are derived from them (DR-0070 decision 4, [`crate::resolve`]) and
    /// `conditions` and `then` are empty.
    #[serde(skip)]
    pub rules: Vec<Rule>,
    /// Named non-recursive helper functions called from rule bodies via
    /// [`RuleAction::Invoke`] (DR-0078, `FR-AUTO-241`); empty when unused.
    #[serde(skip)]
    pub functions: Vec<RuleFunction>,
    /// The id of its page, for one stored with rules once resolved
    /// (`crate::resolve`): a header names its values only (`FR-AUTO-155`).
    #[serde(skip)]
    pub page: String,
    /// The generated names of the properties of pages other than
    /// [`Self::page`] its rules name that the lookup did not load
    /// (`crate::resolve`), mapped to their placeholder location (their page
    /// and property id): a page's document holds none of another's, so it
    /// reads and writes each as a value of any type, and the device, which
    /// reads that page, checks and runs it (`FR-AUTO-044`, `FR-AUTO-222`).
    #[serde(skip)]
    pub other_page_values: BTreeMap<String, Location>,
    /// Optional visual flow canvas layout metadata (`FR-AUTO-043`,
    /// `FR-AUTO-231`, DR-0076): kept for the editor alone; nothing that
    /// checks, analyzes, or runs an automation depends on it.
    #[serde(skip)]
    pub ui: Option<FlowUi>,
    /// Optional Graph-First visual flow document (`FR-AUTO-043`,
    /// `FR-AUTO-237`, DR-0077): explicit nodes with stable IDs and canvas
    /// coordinates plus explicit port-to-port edges, stored alongside the
    /// compiled `rules` that check, analyze, schedule, and run it.
    #[serde(skip)]
    pub flow: Option<StoredFlowGraph>,
}

pub(super) const fn enabled() -> bool {
    true
}

/// The type of a stored value: a property type (FR-PROP).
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
    /// The property type name stored in `{ "type": … }` (`FR-PROP`).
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

/// The bare fields a checklist entry block declares (DR-0060 stage 2, DR-0066):
/// stored as bare scalars, never removed by `()` and never added to. Every
/// other block field (a table row's cell, DR-0060 stage 3) holds a typed
/// property object (`{ "type": …, "value": …, "item_type"?: … }`), may be
/// cleared by `()`, and may be appended to when list-typed (`FR-AUTO-224`).
pub const ENTRY_FIELDS: [&str; 3] = ["checked", "label", "indent"];

/// Maximum plain-text character length of a comment body (`FR-COMMENT-008`, `FR-AUTO-300`).
pub const MAX_COMMENT_BODY_CHARS: usize = 4_000;

/// Synthesized and stored bare fields of a `comment` block inside a `comments`
/// block (`DR-0102`, `FR-AUTO-300`). `_comment_id` backs the DSL `id` field so
/// `BLOCK_KEYS` stays reserved for real CRDT fields.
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

/// Comment fields writable by automations (`For each` `Set`, `FR-AUTO-300`).
pub const COMMENT_WRITABLE_FIELDS: [&str; 1] = ["resolved"];

/// Bare fields exposed on a `poll` block (`DR-0102`, `FR-AUTO-303`).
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

/// Poll fields writable by automations (`Set`, `FR-AUTO-303`).
pub const POLL_WRITABLE_FIELDS: [&str; 1] = ["closed"];

/// Domain event kinds on own-page `comments` and `poll` blocks (`DR-0102`,
/// `FR-AUTO-301`, `FR-AUTO-302`, `FR-AUTO-304`, `FR-AUTO-305`).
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
}

impl BlockEventKind {
    /// Canonical event suffix used in rule headers (`#Comments.comment_added`).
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
        }
    }

    /// Parses a header event suffix into a [`Self`].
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
            _ => None,
        }
    }

    /// Whether this event applies to a `comments` block.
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

    /// Whether this event applies to a `poll` block.
    #[must_use]
    pub const fn is_poll_event(self) -> bool {
        matches!(self, Self::VoteAdded | Self::VoteRemoved | Self::Closed)
    }

    /// Human-readable description for listings and trace labels.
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
        }
    }

    /// Typed `trigger` payload schema emitted by this event (`DR-0102`).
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
        }
        Type::Record { fields }
    }
}

/// Typed `trigger` payload schema shared by `#Poll.closed` and
/// `#Poll.deadline` (`FR-AUTO-305`, `FR-AUTO-306`, `FR-AUTO-308`).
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
    fields.insert(
        "voters".to_owned(),
        Type::List {
            item: Some(Box::new(Type::User)),
        },
    );
    fields.insert(
        "options".to_owned(),
        Type::List {
            item: Some(Box::new(Type::Dict)),
        },
    );
    Type::Record { fields }
}

/// One stored value: a property of a document, or a field of a block of
/// the automation's own document, and its type when the editor knew it.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Slot {
    /// The property's name, or the field's for a block's.
    pub name: String,
    /// Another document (a table row, a checklist entry; DR-0063); none
    /// for the automation's own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document: Option<String>,
    /// A block of the automation's own document whose field `name` is
    /// (DR-0060 stage 2, DR-0066): a checklist entry's `checked`. Never
    /// with `document` or `path`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block: Option<String>,
    /// The type of the value, as the editor saw it. What is stored may have
    /// changed since: it tells the checker what to expect, not the run.
    #[serde(default, rename = "type", skip_serializing_if = "Option::is_none")]
    pub value_type: Option<ValueType>,
    /// The type of a list's items.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_type: Option<ValueType>,
    /// The keys, from the property in, of a value inside dictionaries
    /// (DR-0065): `["owner", "email"]` is the property's `owner` entry's
    /// `email` entry. None for the property itself.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub path: Vec<String>,
    /// Whether this block field stores a typed property object (a table row's
    /// cell, DR-0060 stage 3, `FR-AUTO-224`) rather than a bare checklist
    /// entry field, so a column whose id collides with `ENTRY_FIELDS` under
    /// DR-0067 is still treated as a typed cell.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub typed: bool,
}

impl Slot {
    /// Where the value is.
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
            // A block is named by its id as the page holds it, spaces and
            // all: the core names members by the ids it reads (DR-0067).
            block: self.block.clone().filter(|block| !block.trim().is_empty()),
            property: self.name.trim().to_owned(),
            // A key is the dictionary's as written, spaces too.
            path: self.path.clone(),
        }
    }

    /// Whether it is a field of a block of the automation's own document.
    #[must_use]
    pub fn is_block_field(&self) -> bool {
        self.block.is_some()
    }

    /// Whether it is a bare declared field of a checklist entry (`checked`,
    /// `label`, `indent`), stored bare and never cleared by `()` or added to.
    #[must_use]
    pub fn is_entry_field(&self) -> bool {
        self.is_block_field() && !self.typed && ENTRY_FIELDS.contains(&self.name.trim())
    }

    /// Whether it is a bare (non-property-wrapped) block field: checklist
    /// entry, comment, or poll field (`DR-0066`, `DR-0102`).
    #[must_use]
    pub fn is_bare_block_field(&self) -> bool {
        let name = self.name.trim();
        self.is_block_field()
            && !self.typed
            && (ENTRY_FIELDS.contains(&name)
                || COMMENT_SLOT_FIELDS.contains(&name)
                || POLL_SLOT_FIELDS.contains(&name))
    }

    /// Whether it is a typed cell field of a table row block (DR-0060 stage 3,
    /// `FR-AUTO-224`).
    #[must_use]
    pub fn is_typed_cell(&self) -> bool {
        self.is_block_field() && (self.typed || !self.is_bare_block_field())
    }

    /// The type an expression reads it as.
    #[must_use]
    pub fn ty(&self) -> Type {
        self.value_type
            .map_or(Type::Any, |value_type| Type::of(value_type, self.item_type))
    }
}

/// A variable of an automation: what its expressions read by a name, and
/// its triggers and actions name by a path (`status`, `task.checked`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Handle {
    /// One value: a property of the page, a cell of a table. Its fields
    /// are a [`Slot`]'s.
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
        /// What the editor picked it as, for the editor alone: nothing that
        /// checks or runs an automation reads it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<serde_json::Value>,
    },
    /// An object with named values: a checklist entry (`checked`, `label`),
    /// a table row (a field a column). Expressions read `name.field`.
    Object {
        fields: BTreeMap<String, Slot>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<serde_json::Value>,
    },
    /// A whole checklist or table (DR-0065): a list of objects, one a
    /// member (an entry, a row). Its members are looked up when it runs
    /// ([`Members`]); `fields` gives each field's property, or a block's
    /// field, and type in a member.
    List {
        /// The block whose members it holds.
        block: String,
        /// Whether its members are blocks inside `block` in the
        /// automation's own document, each field a field of the member
        /// (DR-0066): a checklist of the page, whose entries the core reads
        /// inside the write. Otherwise each member is a document of its own,
        /// looked up on the device.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        in_page: bool,
        fields: BTreeMap<String, Slot>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<serde_json::Value>,
    },
}

/// The members of an automation's lists when it runs, by the list's name:
/// each member's fields, where each is stored (DR-0065). A list not given is
/// empty.
pub type Members = BTreeMap<String, Vec<BTreeMap<String, Slot>>>;

/// The most members a list holds in a run: the engine's array cap.
pub const MAX_MEMBERS: usize = 1_000;

/// The names a block's field may not have: what a block read whole holds
/// besides its fields (DR-0060), and an entry's page.
pub const BLOCK_KEYS: [&str; 4] = ["id", "type", "parent", "page"];

/// Where a value is: a property of the automation's own document
/// (`document` none) or of another, or a value inside it (`path`, the keys
/// of dictionaries from the property in; DR-0065); a field of a block of
/// the automation's own document (`block`, DR-0066); or the property or
/// field in every member of a list (`list`), whichever they are. A list's
/// own place, with no property, is what it holds: its members, which a
/// trigger may watch get and lose one (FR-AUTO-056).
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
    /// A property, whole.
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

    /// A field of a block of the automation's own document (DR-0066).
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

    /// The property or field the value is in, whole: where it is stored.
    #[must_use]
    pub fn whole(&self) -> Self {
        Self {
            path: Vec::new(),
            ..self.clone()
        }
    }

    /// Whether a write to one changes the other: the same value, or one
    /// inside the other. A list's members are not known before it runs, so
    /// its field overlaps the same field of its list and the same property
    /// or field of any other document or block (FR-AUTO-079).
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

    /// How a writer reads it: `Meta › owner › email`.
    #[must_use]
    pub fn label(&self) -> String {
        std::iter::once(self.property.as_str())
            .chain(self.path.iter().map(String::as_str))
            .collect::<Vec<_>>()
            .join(" › ")
    }
}

impl Automation {
    /// How a writer reads `location`: resolves table column UUIDs to their
    /// display label from `self.context` (`source.label` / `source.fields`),
    /// falling back to `"Column"` for unnamed columns so error messages never
    /// leak raw column IDs (`FR-AUTO-225`).
    #[must_use]
    pub fn location_label(&self, location: &Location) -> String {
        let with_path = |head: &str| {
            std::iter::once(head)
                .chain(location.path.iter().map(String::as_str))
                .collect::<Vec<_>>()
                .join(" › ")
        };
        if location.block.is_some() || location.list.is_some() {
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
                    Handle::List {
                        block,
                        fields,
                        source,
                        ..
                    } if location.list.as_deref() == Some(block.trim())
                        && location.property.is_empty() =>
                    {
                        if let Some(label) = handle.label().filter(|label| !label.is_empty()) {
                            return with_path(label);
                        }
                        return with_path(if handle.is_checklist_in_page() {
                            "Checklist"
                        } else if handle.is_comments_in_page() {
                            "Comments"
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
                        || location.block.is_some() =>
                    {
                        if let Some((field_key, slot)) = fields
                            .iter()
                            .find(|(_, slot)| slot.name == location.property)
                        {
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
                                || handle.source_kind() == Some("table")
                                || field_key.starts_with("v_col_")
                            {
                                return with_path("Column");
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        location.label()
    }
}

impl Handle {
    /// Every value the handle holds: one for a property, one a field for
    /// an object (with the field's name).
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
            // Its values are its members', known when it runs.
            Self::List { .. } => Vec::new(),
        }
    }

    /// The value `field` names: the property itself for none, an object's
    /// field for one.
    #[must_use]
    pub fn slot(&self, field: Option<&str>) -> Option<Slot> {
        self.slots()
            .into_iter()
            .find_map(|(name, slot)| (name == field).then_some(slot))
    }

    /// The type an expression reads the variable as.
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
            },
        }
    }

    /// What the editor called it, when it said.
    #[must_use]
    pub fn label(&self) -> Option<&str> {
        let (Self::Property { source, .. }
        | Self::Object { source, .. }
        | Self::List { source, .. }) = self;
        source.as_ref()?.get("label")?.as_str()
    }

    /// What kind of value the handle came from (`"table"`, `"row"`, `"cell"`,
    /// `"checklist"`, etc.), when `source` says.
    #[must_use]
    pub fn source_kind(&self) -> Option<&str> {
        let (Self::Property { source, .. }
        | Self::Object { source, .. }
        | Self::List { source, .. }) = self;
        source.as_ref()?.get("kind")?.as_str()
    }

    /// Where a field of a list is in each of its members: its property or
    /// field, in every member of the block (DR-0065). None for a value that
    /// is no list.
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

    /// What a list holds, as a place a trigger watches get and lose a
    /// member (FR-AUTO-056, DR-0066): its own, with no property, which no
    /// write reaches. None for a value that is no list.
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

    /// Whether it is a list of blocks of the automation's own document
    /// (DR-0066).
    #[must_use]
    pub const fn is_list_in_page(&self) -> bool {
        matches!(self, Self::List { in_page: true, .. })
    }

    /// Whether it is a checklist block of the automation's own document
    /// (entries carrying bare `checked` and `label` fields rather than a
    /// typed table's columns; `FR-AUTO-238`).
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

    /// The block id of an own-page checklist handle, or none otherwise
    /// (`FR-AUTO-238`).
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

    /// Whether it is a table block of the automation's own document
    /// (`FR-AUTO-264`, DR-0087).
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

    /// The block id of an own-page table handle, or none otherwise
    /// (`FR-AUTO-264`, DR-0087).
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

    /// Whether it is a `comments` block of the automation's own document
    /// (`FR-AUTO-300`, DR-0102).
    #[must_use]
    pub fn is_comments_in_page(&self) -> bool {
        matches!(self, Self::List { in_page: true, .. }) && self.source_kind() == Some("comments")
    }

    /// The block id of an own-page `comments` handle, or none otherwise
    /// (`FR-AUTO-300`, DR-0102).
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

    /// Whether it is a `poll` block object of the automation's own document
    /// (`FR-AUTO-303`, DR-0102).
    #[must_use]
    pub fn is_poll_in_page(&self) -> bool {
        matches!(self, Self::Object { .. }) && self.source_kind() == Some("poll")
    }

    /// Whether it is an individual field handle of an own-page `poll` block
    /// (`FR-AUTO-303`, DR-0102).
    #[must_use]
    pub fn is_poll_field_in_page(&self) -> bool {
        matches!(self, Self::Property { block: Some(_), .. })
            && self.source_kind() == Some("poll_field")
    }

    /// The block id of an own-page `poll` or `poll_field` handle (`DR-0102`).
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

    /// Whether this handle targets the writable `Poll › Closed` field
    /// (`FR-AUTO-303`, DR-0102).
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
}

/// Splits a path (`status`, `task.checked`) into the variable's name and
/// the field of it.
#[must_use]
pub fn split_path(path: &str) -> (&str, Option<&str>) {
    match path.split_once('.') {
        Some((name, field)) => (name.trim(), Some(field.trim())),
        None => (path.trim(), None),
    }
}

impl Automation {
    /// The values a path names: one for a property or a field, every field
    /// for an object named whole. None when the context has no such path.
    #[must_use]
    pub fn slots_at(&self, path: &str) -> Option<Vec<Slot>> {
        let (name, field) = split_path(path);
        let handle = self.context.get(name)?;
        match (handle, field) {
            (Handle::Object { fields, .. }, None) => Some(fields.values().cloned().collect()),
            // A value inside a dictionary, by its keys after the chip
            // (DR-0071 decision 2, `#Meta.owner.changed`).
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

    /// The one value a path names; none for an object named whole.
    #[must_use]
    pub fn slot_at(&self, path: &str) -> Option<Slot> {
        let (name, field) = split_path(path);
        self.context.get(name)?.slot(field)
    }

    /// The names its expressions may use, with their types.
    #[must_use]
    pub fn env(&self) -> Env {
        let mut env: Env = self
            .context
            .iter()
            .map(|(name, handle)| (name.clone(), handle.ty()))
            .collect();
        // `old.<name>`: each variable as it was before the change that
        // runs the automation (FR-AUTO-053).
        let old = Type::Record {
            fields: env.clone(),
        };
        env.insert("old".to_owned(), old);
        env
    }

    /// Whether it uses a value of another document: it then runs beside
    /// the write that triggers it, on the device, not inside it (DR-0063).
    /// A list's members are documents of their own (DR-0065), unless they
    /// are blocks of the page (DR-0066), which are the page's own, an entry
    /// stored pointing at a page among them (FR-CHECK-092).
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

    /// Where the values a path names are (the value, or each field of an
    /// object or a list, a list's in every member): none when the context
    /// does not name it.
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

/// WHEN an automation runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Trigger {
    /// A change a member's device makes to the value a handle names. Runs on
    /// the device that made the change, offline too.
    Changed { handle: String },
    /// A change a device makes that leaves the list a path names with an
    /// item it did not hold, or the dictionary with a key it did not have.
    Added { handle: String },
    /// The same for an item or a key that is gone.
    Removed { handle: String },
    /// A schedule (DR-0064): every so many minutes, a cron pattern, or a
    /// date and time. Only the server runs it, so it needs no member to be
    /// online, and it never runs offline.
    Schedule(crate::schedule::Schedule),
    /// A trigger emitted by a plugin's persistent background activity
    /// (`DR-0093`, `DR-0095`, `FR-AUTO-275`, `FR-AUTO-280`). Only the server runs it.
    Plugin {
        installation_id: String,
        trigger: String,
        /// Generated Rhai expressions for each declared trigger input
        /// parameter, in parameter order (`FR-AUTO-280`).
        args: Vec<String>,
    },
    /// A domain event on an own-page `comments` or `poll` block (`DR-0102`,
    /// `FR-AUTO-301`, `FR-AUTO-302`, `FR-AUTO-304`, `FR-AUTO-305`). Runs on
    /// the device that made the change, offline too.
    BlockEvent {
        handle: String,
        event: BlockEventKind,
    },
    /// A poll block's deadline expiring (`#Poll.deadline`, `DR-0102`,
    /// `FR-AUTO-306`). Only the server runs it, firing once when due.
    PollDeadline { handle: String, block: String },
}

impl Trigger {
    /// Whether the writer's device runs it (offline too), rather than the
    /// server.
    #[must_use]
    pub const fn runs_on_device(&self) -> bool {
        !matches!(
            self,
            Self::Schedule(_) | Self::Plugin { .. } | Self::PollDeadline { .. }
        )
    }
}

/// THEN: one write. `value` is a Rhai expression.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    /// Writes the expression's value to the handle; `()` removes it.
    Set { handle: String, value: String },
    /// Adds the expression's value at the end of the list the handle holds.
    Append { handle: String, value: String },
    /// Writes in each item of a list (DR-0065): `list` is a list variable,
    /// or what `filter` keeps of it; `then` sets or adds to the item's
    /// fields (`<item>.checked`) or other values, its values reading the
    /// item by the name `item`. Items in the list's order; no For each
    /// inside another.
    ForEach {
        list: String,
        item: String,
        then: Vec<Self>,
    },
    /// Calls a plugin's command (DR-0073, FR-AUTO-131, FR-AUTO-132):
    /// `value` is one call `alias.function(…)` of a command, made once its
    /// turn comes; the actions after it read its answer by the name `as`,
    /// typed as the command's result. Only on a schedule, by the server.
    Call {
        value: String,
        #[serde(default, rename = "as", skip_serializing_if = "Option::is_none")]
        name: Option<String>,
    },
}

impl Action {
    /// The handle a set or an addition writes; none for a For each.
    #[must_use]
    pub fn handle(&self) -> Option<&str> {
        match self {
            Self::Set { handle, .. } | Self::Append { handle, .. } => Some(handle),
            Self::ForEach { .. } | Self::Call { .. } => None,
        }
    }

    /// The expression of the value a set or an addition writes; none for a
    /// For each and a Call.
    #[must_use]
    pub fn value(&self) -> Option<&str> {
        match self {
            Self::Set { value, .. } | Self::Append { value, .. } => Some(value),
            Self::ForEach { .. } | Self::Call { .. } => None,
        }
    }

    /// Every text the action holds: handles, expressions, and a For each's
    /// list, item, and actions.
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

/// Which part of an automation something is about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(tag = "part", content = "index", rename_all = "snake_case")]
pub enum Part {
    /// The automation as a whole: its name, its size, its shape.
    Definition,
    /// The handle at this position of the context, in name order.
    Context(usize),
    /// A rule's header (DR-0071 decision 2), the rule named by the
    /// problem.
    Header,
    /// The trigger at this index of `when`.
    Trigger(usize),
    /// The condition at this index of `if`.
    Condition(usize),
    /// The action at this index of `then`.
    Action(usize),
}
