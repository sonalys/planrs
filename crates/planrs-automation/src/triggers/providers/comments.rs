use std::collections::BTreeMap;

use crate::dsl::Type;
use crate::triggers::descriptor::{
    BlockTriggerDescriptor, SubscriptionScope, TriggerKindDescriptor,
};
use crate::triggers::registry::TriggerProvider;
use crate::triggers::{
    BlockRecord, DerivedTrigger, DocumentTriggerView, ExecutionLocality, FiredTriggerPayload,
    TriggerDerivationContext, TriggerFireContext, TriggerMode,
};

pub const COMMENTS_COMMENT_ADDED_KIND: &str = "comments.comment_added";
pub const COMMENTS_REPLY_ADDED_KIND: &str = "comments.reply_added";
pub const COMMENTS_REACTION_ADDED_KIND: &str = "comments.reaction_added";
pub const COMMENTS_REACTION_REMOVED_KIND: &str = "comments.reaction_removed";
pub const COMMENTS_LIKE_ADDED_KIND: &str = "comments.like_added";
pub const COMMENTS_LIKE_REMOVED_KIND: &str = "comments.like_removed";
pub const COMMENTS_DISLIKE_ADDED_KIND: &str = "comments.dislike_added";
pub const COMMENTS_DISLIKE_REMOVED_KIND: &str = "comments.dislike_removed";

pub struct CommentsTriggerProvider;

fn comment_payload_type() -> Type {
    let mut fields = BTreeMap::new();
    fields.insert("kind".to_owned(), Type::String);
    fields.insert("block_id".to_owned(), Type::String);
    fields.insert("comment_id".to_owned(), Type::String);
    fields.insert("thread_id".to_owned(), Type::String);
    fields.insert("reply_to".to_owned(), Type::String);
    fields.insert("author".to_owned(), Type::User);
    fields.insert("body".to_owned(), Type::String);
    fields.insert("created_at".to_owned(), Type::String);
    fields.insert("resolved".to_owned(), Type::Boolean);
    Type::Record { fields }
}

fn comment_payload_fields() -> BTreeMap<String, String> {
    BTreeMap::from([
        (
            "kind".to_owned(),
            "\"comment_added\" or \"reply_added\"".to_owned(),
        ),
        ("block_id".to_owned(), "Comments block ID".to_owned()),
        ("comment_id".to_owned(), "Posted comment ID".to_owned()),
        (
            "thread_id".to_owned(),
            "Root thread ID (for reply_to)".to_owned(),
        ),
        (
            "reply_to".to_owned(),
            "Parent ID (empty if top-level)".to_owned(),
        ),
        ("author".to_owned(), "Comment author".to_owned()),
        ("body".to_owned(), "Plain-text comment body".to_owned()),
        ("created_at".to_owned(), "ISO-8601 timestamp".to_owned()),
        ("resolved".to_owned(), "Resolved status".to_owned()),
    ])
}

fn reaction_payload_type() -> Type {
    let mut fields = BTreeMap::new();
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
    Type::Record { fields }
}

fn reaction_payload_fields() -> BTreeMap<String, String> {
    BTreeMap::from([
        (
            "kind".to_owned(),
            "\"like\", \"dislike\", or \"emoji\"".to_owned(),
        ),
        ("action".to_owned(), "\"added\" or \"removed\"".to_owned()),
        (
            "emoji".to_owned(),
            "Emoji (empty for like/dislike)".to_owned(),
        ),
        ("user".to_owned(), "Member who reacted".to_owned()),
        ("block_id".to_owned(), "Comments block ID".to_owned()),
        ("comment_id".to_owned(), "Target comment ID".to_owned()),
        ("thread_id".to_owned(), "Root thread ID".to_owned()),
        ("reply_to".to_owned(), "Parent ID if a reply".to_owned()),
        ("comment_author".to_owned(), "Comment author".to_owned()),
        (
            "comment_body".to_owned(),
            "Plain-text comment body".to_owned(),
        ),
        ("like_count".to_owned(), "Updated like count".to_owned()),
        (
            "dislike_count".to_owned(),
            "Updated dislike count".to_owned(),
        ),
        (
            "reaction_count".to_owned(),
            "Updated emoji reaction count".to_owned(),
        ),
    ])
}

#[allow(clippy::too_many_arguments)]
fn event_descriptor(
    id: &str,
    dsl_event: &str,
    label: &str,
    summary_label: &str,
    default_for_block: bool,
    payload: Type,
    payload_fields: BTreeMap<String, String>,
    payload_about: &str,
) -> TriggerKindDescriptor {
    TriggerKindDescriptor {
        id: id.to_owned(),
        dsl_event: dsl_event.to_owned(),
        label: label.to_owned(),
        summary_label: summary_label.to_owned(),
        hint: None,
        mode: TriggerMode::Event,
        locality: ExecutionLocality::DeviceEvent,
        supports_plugin_calls: false,
        default_for_block,
        payload,
        payload_fields,
        payload_about: payload_about.to_owned(),
        config_params: Vec::new(),
    }
}

impl TriggerProvider for CommentsTriggerProvider {
    fn block_type(&self) -> &'static str {
        "comments"
    }

    fn watched_child_block_types(&self) -> &'static [&'static str] {
        &["comment"]
    }

    fn descriptor(&self) -> BlockTriggerDescriptor {
        let comment_ty = comment_payload_type();
        let comment_fields = comment_payload_fields();
        let comment_about = "Details of the comment or reply that was posted.";
        let reaction_ty = reaction_payload_type();
        let reaction_fields = reaction_payload_fields();
        let reaction_about = "Details of the like, dislike, or emoji reaction change on a comment.";
        BlockTriggerDescriptor {
            block_type: "comments".to_owned(),
            display_name: "Comments".to_owned(),
            subscription_scope: SubscriptionScope::Exact,
            child_block_types: vec!["comment".to_owned()],
            triggers: vec![
                event_descriptor(
                    COMMENTS_COMMENT_ADDED_KIND,
                    "comment_added",
                    "Comment added",
                    "comment added",
                    true,
                    comment_ty.clone(),
                    comment_fields.clone(),
                    comment_about,
                ),
                event_descriptor(
                    COMMENTS_REPLY_ADDED_KIND,
                    "reply_added",
                    "Reply added",
                    "reply added",
                    false,
                    comment_ty,
                    comment_fields,
                    comment_about,
                ),
                event_descriptor(
                    COMMENTS_REACTION_ADDED_KIND,
                    "reaction_added",
                    "Reaction, like, or dislike added",
                    "reaction, like, or dislike added",
                    false,
                    reaction_ty.clone(),
                    reaction_fields.clone(),
                    reaction_about,
                ),
                event_descriptor(
                    COMMENTS_REACTION_REMOVED_KIND,
                    "reaction_removed",
                    "Reaction, like, or dislike removed",
                    "reaction, like, or dislike removed",
                    false,
                    reaction_ty.clone(),
                    reaction_fields.clone(),
                    reaction_about,
                ),
                event_descriptor(
                    COMMENTS_LIKE_ADDED_KIND,
                    "like_added",
                    "Like added",
                    "like added",
                    false,
                    reaction_ty.clone(),
                    reaction_fields.clone(),
                    reaction_about,
                ),
                event_descriptor(
                    COMMENTS_LIKE_REMOVED_KIND,
                    "like_removed",
                    "Like removed",
                    "like removed",
                    false,
                    reaction_ty.clone(),
                    reaction_fields.clone(),
                    reaction_about,
                ),
                event_descriptor(
                    COMMENTS_DISLIKE_ADDED_KIND,
                    "dislike_added",
                    "Dislike added",
                    "dislike added",
                    false,
                    reaction_ty.clone(),
                    reaction_fields.clone(),
                    reaction_about,
                ),
                event_descriptor(
                    COMMENTS_DISLIKE_REMOVED_KIND,
                    "dislike_removed",
                    "Dislike removed",
                    "dislike removed",
                    false,
                    reaction_ty,
                    reaction_fields,
                    reaction_about,
                ),
            ],
        }
    }

    fn derive_scheduled(
        &self,
        _block: &BlockRecord,
        _doc: &DocumentTriggerView,
        _ctx: &TriggerDerivationContext<'_>,
    ) -> Vec<DerivedTrigger> {
        Vec::new()
    }

    fn build_scheduled_firing(
        &self,
        _block: &BlockRecord,
        _trigger: &DerivedTrigger,
        _doc: &DocumentTriggerView,
        _ctx: &TriggerFireContext<'_>,
    ) -> Option<FiredTriggerPayload> {
        None
    }
}
