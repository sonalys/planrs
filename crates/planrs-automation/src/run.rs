use std::collections::{BTreeMap, BTreeSet};

use serde::Serialize;
use serde_json::{Value, json};

use crate::analysis::{Problem, analyze_in};
use crate::dsl::Plugins;
use crate::engine::{self, Bindings, dynamic_preview};
use crate::model::{
    Action, Automation, BlockEventKind, Handle, Location, MAX_COMMENT_BODY_CHARS,
    MAX_COMMENT_HTML_CHARS, MAX_MEMBERS, Members, Part, Slot, Trigger, split_path,
};
use crate::plugins::{PluginAnswers, PluginCall, PluginCatalog, Stop};
use crate::trace::{
    StepRecord, TraceBranch, TraceCollector, TraceStep, TraceStepKind, TraceStepStatus,
};
use crate::triggers::{FiredTriggerPayload, TriggerOwnerKind, TriggerRegistry};
use crate::values;
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Fired {
    Changed {
        handle: String,
    },
    Added {
        handle: String,
        items: Vec<Value>,
    },
    Removed {
        handle: String,
        items: Vec<Value>,
    },
    Schedule,
    Rules {
        rules: Vec<usize>,
    },
    Plugin {
        installation_id: String,
        trigger: String,
        inputs_json: String,
        payload: Value,
    },
    BlockTrigger {
        handle: Option<String>,
        fired: Box<FiredTriggerPayload>,
    },
}

impl Fired {
    pub(crate) fn script_value(&self) -> Value {
        if let Self::Plugin { payload, .. } = self {
            return payload.clone();
        }
        if let Self::BlockTrigger { fired, .. } = self {
            return fired.payload.clone();
        }
        let (kind, handle, added, removed): (&str, &str, &[Value], &[Value]) = match self {
            Self::Changed { handle } => ("changed", handle, &[], &[]),
            Self::Added { handle, items } => ("added", handle, items, &[]),
            Self::Removed { handle, items } => ("removed", handle, &[], items),
            Self::Schedule => ("schedule", "", &[], &[]),
            Self::Rules { .. } => ("rules", "", &[], &[]),
            Self::Plugin { .. } | Self::BlockTrigger { .. } => {
                unreachable!()
            }
        };
        json!({ "kind": kind, "handle": handle, "added": added, "removed": removed })
    }
}
pub(crate) fn items_of(value: &Value) -> Vec<Value> {
    match value {
        Value::Array(items) => items.clone(),
        Value::Object(entries) => entries.keys().cloned().map(Value::String).collect(),
        _ => Vec::new(),
    }
}
pub(crate) fn gained(before: &[Value], after: &[Value]) -> Vec<Value> {
    let mut left: Vec<&Value> = before.iter().collect();
    after
        .iter()
        .filter(|item| {
            left.iter()
                .position(|held| held == item)
                .map(|at| left.swap_remove(at))
                .is_none()
        })
        .cloned()
        .collect()
}
pub(crate) struct Values<'a> {
    pub(crate) stored: &'a BTreeMap<Location, Value>,
    pub(crate) previous: &'a BTreeMap<Location, Option<Value>>,
}

impl Values<'_> {
    fn now(&self, location: &Location) -> Value {
        values::script_value(values::value_at(
            self.stored.get(&location.whole()),
            &location.path,
        ))
    }
    fn before(&self, location: &Location) -> Value {
        let whole = location.whole();
        let before = match self.previous.get(&whole) {
            Some(before) => before.as_ref(),
            None => self.stored.get(&whole),
        };
        values::script_value(values::value_at(before, &location.path))
    }
    fn value(&self, slot: &Slot, old: bool, member: bool) -> Value {
        let location = slot.location();
        let value = if location.block.is_some() {
            let whole = location.whole();
            let held = match self.previous.get(&whole) {
                Some(before) if old => before.as_ref(),
                _ => self.stored.get(&whole),
            };
            if slot.is_bare_block_field() {
                held.cloned().unwrap_or(Value::Null)
            } else {
                values::script_value(values::value_at(held, &location.path))
            }
        } else if old {
            self.before(&location)
        } else {
            self.now(&location)
        };
        if (member || location.block.is_some()) && !values::reads_as(slot.value_type, &value) {
            Value::Null
        } else {
            value
        }
    }
    pub(crate) fn read(&self, slot: &Slot, old: bool, member: bool) -> Value {
        present(slot, self.value(slot, old, member))
    }
    pub(crate) fn member(&self, member: &BTreeMap<String, Slot>, old: bool) -> Value {
        Value::Object(
            member
                .iter()
                .map(|(field, slot)| (field.clone(), self.read(slot, old, true)))
                .collect(),
        )
    }
}
fn present(slot: &Slot, value: Value) -> Value {
    if value.is_null() && slot.value_type == Some(crate::ValueType::Boolean) {
        Value::Bool(false)
    } else {
        value
    }
}
fn list_changed(
    values: &Values<'_>,
    now: &[BTreeMap<String, Slot>],
    was: &[BTreeMap<String, Slot>],
    field: Option<&str>,
) -> bool {
    match field {
        None => {
            now.len() != was.len()
                || now
                    .iter()
                    .zip(was)
                    .any(|(now, was)| values.member(now, false) != values.member(was, true))
        }
        Some(field) => {
            let read = |members: &[BTreeMap<String, Slot>], old: bool| {
                members
                    .iter()
                    .filter_map(|member| member.get(field))
                    .map(|slot| (slot.location(), values.value(slot, old, true)))
                    .collect::<BTreeMap<Location, Value>>()
            };
            let (after, before) = (read(now, false), read(was, true));
            let at = |values: &BTreeMap<Location, Value>, location: &Location| {
                values.get(location).cloned().unwrap_or(Value::Null)
            };
            after
                .keys()
                .chain(before.keys())
                .any(|location| at(&after, location) != at(&before, location))
        }
    }
}
#[must_use]
pub fn fired(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
) -> Option<Fired> {
    fired_with(automation, stored, previous, &Members::new())
}
#[must_use]
pub fn fired_with(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
) -> Option<Fired> {
    fired_in(automation, stored, previous, members, members)
}
fn eval_trigger_fires(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
    before: &Members,
    trigger: &Trigger,
) -> Option<Fired> {
    let values = Values { stored, previous };
    let changed = |location: &Location| {
        previous.get(&location.whole()).is_some_and(|before| {
            location.path.is_empty()
                || values::value_at(before.as_ref(), &location.path)
                    != values::value_at(stored.get(&location.whole()), &location.path)
        })
    };
    let lists = |name: &str| {
        let now = members.get(name).map_or(&[][..], Vec::as_slice);
        let was = before.get(name).map_or(now, Vec::as_slice);
        (now, was)
    };
    match trigger {
        Trigger::Changed { handle } => {
            let (name, field) = split_path(handle);
            let fires = match automation.context.get(name)? {
                Handle::List { fields, .. } => {
                    if field.is_some_and(|field| !fields.contains_key(field)) {
                        return None;
                    }
                    let (now, was) = lists(name);
                    if now.len() > MAX_MEMBERS || was.len() > MAX_MEMBERS {
                        now != was
                            || now
                                .iter()
                                .chain(was)
                                .flat_map(BTreeMap::values)
                                .any(|slot| previous.contains_key(&slot.location().whole()))
                    } else {
                        list_changed(&values, now, was, field)
                    }
                }
                _ => automation
                    .slots_at(handle)?
                    .iter()
                    .any(|slot| changed(&slot.location())),
            };
            fires.then(|| Fired::Changed {
                handle: handle.clone(),
            })
        }
        Trigger::Added { handle } | Trigger::Removed { handle }
            if matches!(
                automation.context.get(handle.trim()),
                Some(Handle::List { .. })
            ) =>
        {
            let (now, was) = lists(handle.trim());
            if now == was {
                return None;
            }
            let added = matches!(trigger, Trigger::Added { .. });
            let items: Vec<Value> = if now.len() > MAX_MEMBERS || was.len() > MAX_MEMBERS {
                Vec::new()
            } else if added {
                let held: BTreeSet<&BTreeMap<String, Slot>> = was.iter().collect();
                now.iter()
                    .filter(|member| !held.contains(member))
                    .map(|member| values.member(member, false))
                    .collect()
            } else {
                let held: BTreeSet<&BTreeMap<String, Slot>> = now.iter().collect();
                was.iter()
                    .filter(|member| !held.contains(member))
                    .map(|member| values.member(member, true))
                    .collect()
            };
            if now.len() > MAX_MEMBERS || was.len() > MAX_MEMBERS {
                let handle = handle.clone();
                return Some(if added {
                    Fired::Added { handle, items }
                } else {
                    Fired::Removed { handle, items }
                });
            }
            (!items.is_empty()).then(|| {
                let handle = handle.clone();
                if added {
                    Fired::Added { handle, items }
                } else {
                    Fired::Removed { handle, items }
                }
            })
        }
        Trigger::Added { handle } | Trigger::Removed { handle } => {
            let location = automation.slot_at(handle)?.location();
            let before = items_of(&values::script_value(values::value_at(
                previous.get(&location.whole())?.as_ref(),
                &location.path,
            )));
            let after = items_of(&values::script_value(values::value_at(
                stored.get(&location.whole()),
                &location.path,
            )));
            let (items, added) = match trigger {
                Trigger::Added { .. } => (gained(&before, &after), true),
                _ => (gained(&after, &before), false),
            };
            (!items.is_empty()).then(|| {
                let handle = handle.clone();
                if added {
                    Fired::Added { handle, items }
                } else {
                    Fired::Removed { handle, items }
                }
            })
        }
        Trigger::BlockTrigger {
            handle,
            block,
            trigger_kind,
            slot_key,
            ..
        } => {
            let event = BlockEventKind::from_trigger_kind(trigger_kind)?;
            eval_block_event_payload(automation, stored, previous, members, before, handle, event)
                .map(|payload| Fired::BlockTrigger {
                    handle: Some(handle.clone()),
                    fired: Box::new(FiredTriggerPayload {
                        trigger_kind: trigger_kind.clone(),
                        owner_kind: TriggerOwnerKind::Block,
                        owner_id: block.clone(),
                        parent_block_id: None,
                        slot_key: slot_key.clone(),
                        occurrence_key: None,
                        fired_at_ms: None,
                        payload,
                        notification: None,
                    }),
                })
        }
        Trigger::Schedule(_) | Trigger::Plugin { .. } => None,
    }
}

fn value_as_string(value: Option<&Value>) -> String {
    value.and_then(Value::as_str).unwrap_or_default().to_owned()
}

fn value_as_i64(value: Option<&Value>) -> i64 {
    value.and_then(Value::as_i64).unwrap_or(0)
}

fn value_as_bool(value: Option<&Value>) -> bool {
    value.and_then(Value::as_bool).unwrap_or(false)
}

fn string_list(value: Option<&Value>) -> Vec<Value> {
    value.and_then(Value::as_array).map_or_default(Clone::clone)
}

fn member_block_id(member: &BTreeMap<String, Slot>) -> Option<&str> {
    member
        .get("id")
        .and_then(|slot| slot.block.as_deref())
        .or_else(|| member.values().find_map(|slot| slot.block.as_deref()))
}
#[must_use]
pub(crate) fn poll_status_payload(
    kind: &str,
    block_id: &str,
    stored: &BTreeMap<Location, Value>,
    deadline_override: Option<&str>,
) -> Value {
    let field = |name: &str| stored.get(&Location::field(block_id.to_owned(), name.to_owned()));
    let question = value_as_string(field("question"));
    let closed = value_as_bool(field("closed"));
    let deadline =
        deadline_override.map_or_else(|| value_as_string(field("deadline")), str::to_owned);
    let total_votes = value_as_i64(field("total_votes"));
    let voter_count = value_as_i64(field("voter_count"));
    let voters = field("voters")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let options = field("options")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    json!({
        "kind": kind,
        "block_id": block_id,
        "question": question,
        "closed": closed,
        "deadline": deadline,
        "total_votes": total_votes,
        "voter_count": voter_count,
        "voters": voters,
        "options": options,
    })
}
#[expect(
    clippy::too_many_lines,
    reason = "handles all comments and poll block event diffs cleanly in one pure function"
)]
#[must_use]
pub(crate) fn eval_block_event_payload(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
    before: &Members,
    handle_name: &str,
    event: BlockEventKind,
) -> Option<Value> {
    let values = Values { stored, previous };
    let handle = automation.context.get(handle_name.trim())?;
    match event {
        BlockEventKind::CommentAdded | BlockEventKind::ReplyAdded => {
            let block_id = handle.comments_block()?;
            let now_list = members
                .get(handle_name.trim())
                .map_or(&[][..], Vec::as_slice);
            let was_list = before
                .get(handle_name.trim())
                .map_or(now_list, Vec::as_slice);
            let was_ids: BTreeSet<&str> = was_list.iter().filter_map(member_block_id).collect();
            for member in now_list {
                let Some(comment_id) = member_block_id(member) else {
                    continue;
                };
                if was_ids.contains(comment_id) {
                    continue;
                }
                let obj = values.member(member, false);
                let reply_to = value_as_string(obj.get("reply_to"));
                let is_reply = !reply_to.is_empty();
                let matches_kind = match event {
                    BlockEventKind::CommentAdded => !is_reply,
                    BlockEventKind::ReplyAdded => is_reply,
                    _ => false,
                };
                if !matches_kind {
                    continue;
                }
                let thread_id = if is_reply {
                    reply_to.clone()
                } else {
                    comment_id.to_owned()
                };
                return Some(json!({
                    "kind": event.as_str(),
                    "block_id": block_id,
                    "comment_id": comment_id,
                    "thread_id": thread_id,
                    "reply_to": reply_to,
                    "author": value_as_string(obj.get("author")),
                    "body": value_as_string(obj.get("body")),
                    "created_at": value_as_string(obj.get("created_at")),
                    "resolved": value_as_bool(obj.get("resolved")),
                }));
            }
            None
        }
        BlockEventKind::ReactionAdded
        | BlockEventKind::ReactionRemoved
        | BlockEventKind::LikeAdded
        | BlockEventKind::LikeRemoved
        | BlockEventKind::DislikeAdded
        | BlockEventKind::DislikeRemoved => {
            let block_id = handle.comments_block()?;
            let now_list = members
                .get(handle_name.trim())
                .map_or(&[][..], Vec::as_slice);
            let was_list = before
                .get(handle_name.trim())
                .map_or(now_list, Vec::as_slice);
            let was_ids: BTreeSet<&str> = was_list.iter().filter_map(member_block_id).collect();
            for member in now_list {
                let Some(comment_id) = member_block_id(member) else {
                    continue;
                };
                if !was_ids.contains(comment_id) {
                    continue;
                }
                let now_obj = values.member(member, false);
                let was_obj = values.member(member, true);
                let reply_to = value_as_string(now_obj.get("reply_to"));
                let thread_id = if reply_to.is_empty() {
                    comment_id.to_owned()
                } else {
                    reply_to.clone()
                };
                let make_payload = |kind: &str, action: &str, emoji: &str, user: &str| {
                    json!({
                        "kind": kind,
                        "action": action,
                        "emoji": emoji,
                        "user": user,
                        "block_id": block_id,
                        "comment_id": comment_id,
                        "thread_id": thread_id,
                        "reply_to": reply_to,
                        "comment_author": value_as_string(now_obj.get("author")),
                        "comment_body": value_as_string(now_obj.get("body")),
                        "like_count": value_as_i64(now_obj.get("like_count")),
                        "dislike_count": value_as_i64(now_obj.get("dislike_count")),
                        "reaction_count": value_as_i64(now_obj.get("reaction_count")),
                    })
                };
                let was_likes = string_list(was_obj.get("likes"));
                let now_likes = string_list(now_obj.get("likes"));
                if matches!(
                    event,
                    BlockEventKind::LikeAdded | BlockEventKind::ReactionAdded
                ) && let Some(user) = gained(&was_likes, &now_likes)
                    .into_iter()
                    .find_map(|v| v.as_str().map(str::to_owned))
                {
                    return Some(make_payload("like", "added", "", &user));
                }
                if matches!(
                    event,
                    BlockEventKind::LikeRemoved | BlockEventKind::ReactionRemoved
                ) && let Some(user) = gained(&now_likes, &was_likes)
                    .into_iter()
                    .find_map(|v| v.as_str().map(str::to_owned))
                {
                    return Some(make_payload("like", "removed", "", &user));
                }
                let was_dislikes = string_list(was_obj.get("dislikes"));
                let now_dislikes = string_list(now_obj.get("dislikes"));
                if matches!(
                    event,
                    BlockEventKind::DislikeAdded | BlockEventKind::ReactionAdded
                ) && let Some(user) = gained(&was_dislikes, &now_dislikes)
                    .into_iter()
                    .find_map(|v| v.as_str().map(str::to_owned))
                {
                    return Some(make_payload("dislike", "added", "", &user));
                }
                if matches!(
                    event,
                    BlockEventKind::DislikeRemoved | BlockEventKind::ReactionRemoved
                ) && let Some(user) = gained(&now_dislikes, &was_dislikes)
                    .into_iter()
                    .find_map(|v| v.as_str().map(str::to_owned))
                {
                    return Some(make_payload("dislike", "removed", "", &user));
                }
                if matches!(
                    event,
                    BlockEventKind::ReactionAdded | BlockEventKind::ReactionRemoved
                ) {
                    let was_map = was_obj.get("reactions").and_then(Value::as_object);
                    let now_map = now_obj.get("reactions").and_then(Value::as_object);
                    let mut emojis: BTreeSet<&str> = BTreeSet::new();
                    if let Some(m) = was_map {
                        emojis.extend(m.keys().map(String::as_str));
                    }
                    if let Some(m) = now_map {
                        emojis.extend(m.keys().map(String::as_str));
                    }
                    for emoji in emojis {
                        let was_users = string_list(was_map.and_then(|m| m.get(emoji)));
                        let now_users = string_list(now_map.and_then(|m| m.get(emoji)));
                        let diff = if matches!(event, BlockEventKind::ReactionAdded) {
                            gained(&was_users, &now_users)
                        } else {
                            gained(&now_users, &was_users)
                        };
                        if let Some(user) =
                            diff.into_iter().find_map(|v| v.as_str().map(str::to_owned))
                        {
                            let action = if matches!(event, BlockEventKind::ReactionAdded) {
                                "added"
                            } else {
                                "removed"
                            };
                            return Some(make_payload("reaction", action, emoji, &user));
                        }
                    }
                }
            }
            None
        }
        BlockEventKind::VoteAdded | BlockEventKind::VoteRemoved => {
            let block_id = handle.poll_block()?;
            let Handle::Object { fields, .. } = handle else {
                return None;
            };
            let options_slot = fields.get("options")?;
            let now_options = values.read(options_slot, false, false);
            let was_options = values.read(options_slot, true, false);
            let now_arr = now_options.as_array()?;
            let was_arr = was_options.as_array()?;
            let was_by_id: BTreeMap<&str, &serde_json::Map<String, Value>> = was_arr
                .iter()
                .filter_map(Value::as_object)
                .filter_map(|opt| opt.get("id").and_then(Value::as_str).map(|id| (id, opt)))
                .collect();
            let question = fields
                .get("question")
                .map_or_default(|slot| value_as_string(Some(&values.read(slot, false, false))));
            let total_votes = fields.get("total_votes").map_or(0, |slot| {
                value_as_i64(Some(&values.read(slot, false, false)))
            });
            let voter_count = fields.get("voter_count").map_or(0, |slot| {
                value_as_i64(Some(&values.read(slot, false, false)))
            });
            for now_opt in now_arr.iter().filter_map(Value::as_object) {
                let Some(opt_id) = now_opt.get("id").and_then(Value::as_str) else {
                    continue;
                };
                let Some(was_opt) = was_by_id.get(opt_id) else {
                    continue;
                };
                let was_votes = string_list(was_opt.get("votes"));
                let now_votes = string_list(now_opt.get("votes"));
                let diff = if matches!(event, BlockEventKind::VoteAdded) {
                    gained(&was_votes, &now_votes)
                } else {
                    gained(&now_votes, &was_votes)
                };
                if let Some(voter) = diff.into_iter().find_map(|v| v.as_str().map(str::to_owned)) {
                    let action = if matches!(event, BlockEventKind::VoteAdded) {
                        "added"
                    } else {
                        "removed"
                    };
                    return Some(json!({
                        "kind": event.as_str(),
                        "action": action,
                        "block_id": block_id,
                        "question": question,
                        "option_id": opt_id,
                        "option_label": value_as_string(now_opt.get("label")),
                        "voter": voter,
                        "option_votes": value_as_i64(now_opt.get("vote_count")),
                        "total_votes": total_votes,
                        "voter_count": voter_count,
                    }));
                }
            }
            None
        }
        BlockEventKind::Closed => {
            let block_id = handle.poll_block()?;
            let Handle::Object { fields, .. } = handle else {
                return None;
            };
            let closed_slot = fields.get("closed")?;
            let closed_loc = closed_slot.location().whole();
            if !previous.contains_key(&closed_loc) {
                return None;
            }
            let was_closed = values
                .read(closed_slot, true, false)
                .as_bool()
                .unwrap_or(false);
            let now_closed = values
                .read(closed_slot, false, false)
                .as_bool()
                .unwrap_or(false);
            if was_closed || !now_closed {
                return None;
            }
            Some(poll_status_payload("closed", block_id, stored, None))
        }
        BlockEventKind::TaskCompleted => {
            if let Some(block_id) = handle.recurring_block() {
                let now_list = members
                    .get(handle_name.trim())
                    .map_or(&[][..], Vec::as_slice);
                let was_list = before
                    .get(handle_name.trim())
                    .map_or(now_list, Vec::as_slice);
                let was_by_id: BTreeMap<&str, &BTreeMap<String, Slot>> = was_list
                    .iter()
                    .filter_map(|m| member_block_id(m).map(|id| (id, m)))
                    .collect();
                for member in now_list {
                    let Some(task_id) = member_block_id(member) else {
                        continue;
                    };
                    let now_obj = values.member(member, false);
                    let now_count = value_as_i64(now_obj.get("completed_count"));
                    let (was_count, was_assigned_to) =
                        if let Some(was_member) = was_by_id.get(task_id) {
                            let was_obj = values.member(was_member, true);
                            (
                                value_as_i64(was_obj.get("completed_count")),
                                value_as_string(was_obj.get("assignee")),
                            )
                        } else {
                            (0, String::new())
                        };
                    if now_count <= was_count {
                        continue;
                    }
                    return Some(json!({
                        "kind": "task_completed",
                        "block_id": block_id,
                        "task_id": task_id,
                        "task_title": value_as_string(now_obj.get("title")),
                        "count": now_count,
                        "completed_by": value_as_string(now_obj.get("last_completed_by")),
                        "completed_at": value_as_string(now_obj.get("last_completed_at")),
                        "was_assigned_to": was_assigned_to,
                        "assignee": value_as_string(now_obj.get("assignee")),
                        "next_assignee": value_as_string(now_obj.get("next_assignee")),
                        "due_at": value_as_string(now_obj.get("due_at")),
                        "status": value_as_string(now_obj.get("status")),
                        "history": now_obj
                            .get("history")
                            .and_then(Value::as_array)
                            .cloned()
                            .unwrap_or_default(),
                    }));
                }
                None
            } else if let Some(task_id) = handle.recurring_task_block() {
                let Handle::Object { fields, .. } = handle else {
                    return None;
                };
                let count_slot = fields.get("completed_count")?;
                let count_loc = count_slot.location().whole();
                if !previous.contains_key(&count_loc) {
                    return None;
                }
                let was_count = value_as_i64(Some(&values.read(count_slot, true, false)));
                let now_count = value_as_i64(Some(&values.read(count_slot, false, false)));
                if now_count <= was_count {
                    return None;
                }
                let read_now = |name: &str| {
                    fields.get(name).map_or_else(String::new, |slot| {
                        value_as_string(Some(&values.read(slot, false, false)))
                    })
                };
                let was_assigned_to = fields.get("assignee").map_or_else(String::new, |slot| {
                    value_as_string(Some(&values.read(slot, true, false)))
                });
                let history = fields
                    .get("history")
                    .and_then(|slot| values.read(slot, false, false).as_array().cloned())
                    .unwrap_or_default();
                let block_id = read_now("block_id");
                Some(json!({
                    "kind": "task_completed",
                    "block_id": if block_id.is_empty() { task_id.to_owned() } else { block_id },
                    "task_id": task_id,
                    "task_title": read_now("title"),
                    "count": now_count,
                    "completed_by": read_now("last_completed_by"),
                    "completed_at": read_now("last_completed_at"),
                    "was_assigned_to": was_assigned_to,
                    "assignee": read_now("assignee"),
                    "next_assignee": read_now("next_assignee"),
                    "due_at": read_now("due_at"),
                    "status": read_now("status"),
                    "history": history,
                }))
            } else {
                None
            }
        }
    }
}
pub(crate) fn trigger_matches_change(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
    before: &Members,
    trigger: &Trigger,
) -> bool {
    eval_trigger_fires(automation, stored, previous, members, before, trigger).is_some()
}
#[must_use]
pub fn fired_in(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
    before: &Members,
) -> Option<Fired> {
    let trigger_fires = |trigger: &Trigger| {
        eval_trigger_fires(automation, stored, previous, members, before, trigger)
    };
    if automation.rules.is_empty() {
        return automation.when.iter().find_map(trigger_fires);
    }
    let fired: BTreeSet<usize> = automation
        .when
        .iter()
        .enumerate()
        .filter(|(_, trigger)| trigger_fires(trigger).is_some())
        .map(|(index, _)| index)
        .collect();
    let rules: Vec<usize> = automation
        .rules
        .iter()
        .enumerate()
        .filter(|(_, rule)| rule.triggers.iter().any(|trigger| fired.contains(trigger)))
        .map(|(index, _)| index)
        .collect();
    (!rules.is_empty()).then_some(Fired::Rules { rules })
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, serde::Deserialize)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "wire-compatible JSON write-mode flags mirroring JS AutomationWrite (DR-0066, DR-0102)"
)]
pub struct Write {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block: Option<String>,
    pub property: String,
    pub value: Option<Value>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub append_entry: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub replace_checklist: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub replace_table: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub append_comment: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub set_poll_closed: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub append_recurring_task: bool,
}
pub const MAX_NOTIFICATION_TITLE_CHARS: usize = 200;
pub const MAX_NOTIFICATION_BODY_CHARS: usize = 1_000;
pub const MAX_NOTIFICATION_ACTION_LABEL_CHARS: usize = 80;
pub const MAX_RUN_NOTIFICATIONS: usize = 32;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, serde::Deserialize)]
pub struct EmittedNotification {
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub recipients: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub property: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action_label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum Outcome {
    Skipped {
        condition: usize,
    },
    Ran {
        writes: Vec<Write>,
    },
    Rules {
        rules: Vec<RuleRun>,
        writes: Vec<Write>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        notifications: Vec<EmittedNotification>,
    },
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RuleRun {
    pub rule: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped: Option<usize>,
    pub writes: Vec<Write>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notifications: Vec<EmittedNotification>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Round {
    Done {
        outcome: Outcome,
        made: Vec<PluginCall>,
    },
    Needs {
        call: PluginCall,
        part: Part,
    },
}
#[derive(Debug, Clone, Copy)]
pub struct Answers<'a> {
    pub catalog: &'a PluginCatalog,
    pub answers: &'a PluginAnswers,
}
pub(crate) enum PlannedTarget {
    Slot(Slot),
    ChecklistEntry {
        block: String,
        location: Location,
    },
    ChecklistReplace {
        block: String,
        location: Location,
    },
    TableReplace {
        block: String,
        location: Location,
        fields: BTreeMap<String, Slot>,
    },
    CommentAppend {
        block: String,
        location: Location,
    },
    PollClosed {
        block: String,
        location: Location,
    },
    RecurringTaskAppend {
        block: String,
        location: Location,
    },
    RecurringTaskField {
        block: String,
        field: String,
        location: Location,
    },
}
pub type TraceClock<'a> = &'a dyn Fn() -> u64;
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TracedRound {
    pub round: Round,
    pub steps: Vec<TraceStep>,
    pub duration_us: u64,
    pub truncated: bool,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TracedOutcome {
    pub outcome: Outcome,
    pub steps: Vec<TraceStep>,
    pub duration_us: u64,
    pub truncated: bool,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TracedFailure {
    pub failure: Failure,
    pub steps: Vec<TraceStep>,
    pub duration_us: u64,
    pub truncated: bool,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Failure {
    pub problems: Vec<Problem>,
}
struct Compiled {
    ast: rhai::AST,
    rewrite: crate::dsl::Rewrite,
    written: String,
}

impl Compiled {
    fn error(&self, error: &str) -> String {
        self.rewrite.written_message(&self.written, error)
    }
    fn evaluate(&self, bindings: &mut Bindings) -> Result<Value, String> {
        engine::evaluate(bindings, &self.ast).map_err(|error| self.error(&error))
    }
}

impl Failure {
    pub(crate) fn one(part: Part, message: impl Into<String>) -> Self {
        Self {
            problems: vec![Problem::new(part, message)],
        }
    }
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        for (index, problem) in self.problems.iter().enumerate() {
            if index > 0 {
                f.write_str("; ")?;
            }
            if let Some(rule) = problem.rule {
                write!(f, "rule {}, ", rule + 1)?;
            }
            write!(f, "{:?}: {}", problem.part, problem.message)?;
        }
        Ok(())
    }
}
pub fn run(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    fired: &Fired,
    now: i64,
) -> Result<Outcome, Failure> {
    run_with(automation, stored, previous, &Members::new(), fired, now)
}
pub fn run_with(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
    fired: &Fired,
    now: i64,
) -> Result<Outcome, Failure> {
    run_in(automation, stored, previous, members, members, fired, now)
}
pub fn run_in(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
    before: &Members,
    fired: &Fired,
    now: i64,
) -> Result<Outcome, Failure> {
    let catalog = crate::plugins::catalog();
    let answers = PluginAnswers::new();
    let plugins = Answers {
        catalog: &catalog,
        answers: &answers,
    };
    match run_answered(
        automation, stored, previous, members, before, fired, now, plugins,
    )? {
        Round::Done { outcome, .. } => Ok(outcome),
        Round::Needs { call, part } => Err(Failure::one(
            part,
            format!(
                "{}: a plugin is called only by the server, on a schedule or plugin trigger",
                call.name()
            ),
        )),
    }
}
#[expect(
    clippy::too_many_arguments,
    reason = "run_in inputs plus optional monotonic clock and display labels"
)]
pub fn run_in_traced(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
    before: &Members,
    fired: &Fired,
    now: i64,
    clock: Option<TraceClock<'_>>,
    labels: Option<&BTreeMap<String, String>>,
) -> Result<TracedOutcome, TracedFailure> {
    let catalog = crate::plugins::catalog();
    run_in_traced_with(
        automation, stored, previous, members, before, fired, now, &catalog, clock, labels,
    )
}

#[expect(
    clippy::too_many_arguments,
    reason = "internal helper sharing run_in_traced implementation with an explicit catalog"
)]
pub(crate) fn run_in_traced_with(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
    before: &Members,
    fired: &Fired,
    now: i64,
    catalog: &PluginCatalog,
    clock: Option<TraceClock<'_>>,
    labels: Option<&BTreeMap<String, String>>,
) -> Result<TracedOutcome, TracedFailure> {
    let answers = PluginAnswers::new();
    let plugins = Answers {
        catalog,
        answers: &answers,
    };
    let traced = run_traced_inner(
        automation, stored, previous, members, before, fired, now, plugins, clock, labels, false,
    )?;
    match traced.round {
        Round::Done { outcome, .. } => Ok(TracedOutcome {
            outcome,
            steps: traced.steps,
            duration_us: traced.duration_us,
            truncated: traced.truncated,
        }),
        Round::Needs { call, part } => {
            let message = format!(
                "{}: a plugin is called only by the server, on a schedule or plugin trigger",
                call.name()
            );
            let mut steps = traced.steps;
            let mut truncated = traced.truncated;
            crate::trace::annotate_needs_call_failure_steps(
                &mut steps,
                &call.name(),
                &message,
                traced.duration_us,
                &mut truncated,
            );
            Err(TracedFailure {
                failure: Failure::one(part, message),
                steps,
                duration_us: traced.duration_us,
                truncated,
            })
        }
    }
}
#[expect(
    clippy::too_many_arguments,
    reason = "run_in's inputs and the plugins' answers, as the server gives them"
)]
pub fn run_answered(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
    before: &Members,
    fired: &Fired,
    now: i64,
    plugins: Answers<'_>,
) -> Result<Round, Failure> {
    run_answered_traced(
        automation, stored, previous, members, before, fired, now, plugins, None, None,
    )
    .map(|traced| traced.round)
    .map_err(|traced| traced.failure)
}
#[expect(
    clippy::too_many_arguments,
    reason = "run_answered inputs plus optional monotonic clock and display labels"
)]
pub fn run_answered_traced(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
    before: &Members,
    fired: &Fired,
    now: i64,
    plugins: Answers<'_>,
    clock: Option<TraceClock<'_>>,
    labels: Option<&BTreeMap<String, String>>,
) -> Result<TracedRound, TracedFailure> {
    run_traced_inner(
        automation, stored, previous, members, before, fired, now, plugins, clock, labels, true,
    )
}

#[expect(
    clippy::too_many_arguments,
    reason = "shared traced execution engine for server multi-round (allow_needs = true) and client single-round (allow_needs = false) runs"
)]
fn run_traced_inner(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    members: &Members,
    before: &Members,
    fired: &Fired,
    now: i64,
    plugins: Answers<'_>,
    clock: Option<TraceClock<'_>>,
    labels: Option<&BTreeMap<String, String>>,
    allow_needs: bool,
) -> Result<TracedRound, TracedFailure> {
    let Answers { catalog, answers } = plugins;
    let mut merged_labels = crate::rules::labels_of(automation);
    merged_labels.extend(crate::dsl::document::catalog_labels(catalog));
    if let Some(extra) = labels {
        merged_labels.extend(extra.iter().map(|(k, v)| (k.clone(), v.clone())));
    }
    let mut collector = TraceCollector::new(clock, merged_labels);
    let pre_start = collector.begin_step();
    if let Err(problems) = analyze_in(
        automation,
        Plugins {
            catalog,
            lenient: true,
        },
    ) {
        let msg = problems.first().map_or_else(
            || "automation has validation errors".to_owned(),
            |p| p.message.clone(),
        );
        collector.finish_step(
            pre_start,
            StepRecord {
                node_id: None,
                kind: TraceStepKind::Trigger,
                label: "Validation".to_owned(),
                status: TraceStepStatus::Error,
                branch: None,
                input: None,
                output: None,
                error: Some(msg),
                extra_plugin_us: 0,
            },
        );
        let (steps, duration_us, truncated) = collector.into_parts();
        return Err(TracedFailure {
            failure: Failure { problems },
            steps,
            duration_us,
            truncated,
        });
    }
    if let Err(failure) =
        check_members(automation, members).and_then(|()| check_members(automation, before))
    {
        let msg = failure
            .problems
            .first()
            .map_or_else(|| failure.to_string(), |p| p.message.clone());
        collector.finish_step(
            pre_start,
            StepRecord {
                node_id: None,
                kind: TraceStepKind::Trigger,
                label: "List check".to_owned(),
                status: TraceStepStatus::Error,
                branch: None,
                input: None,
                output: None,
                error: Some(msg),
                extra_plugin_us: 0,
            },
        );
        let (steps, duration_us, truncated) = collector.into_parts();
        return Err(TracedFailure {
            failure,
            steps,
            duration_us,
            truncated,
        });
    }
    let lists = Lists { members, before };
    let (ran, stop) = engine::run_budget(|| {
        let mut run_body = || {
            crate::plugins::with_answers(catalog, answers, || {
                if automation.rules.is_empty() {
                    run_checked(
                        automation,
                        stored,
                        previous,
                        &lists,
                        fired,
                        now,
                        catalog,
                        &mut collector,
                    )
                } else {
                    crate::rules::run_rules(
                        automation,
                        (stored, previous),
                        (lists.members, lists.before),
                        fired,
                        now,
                        catalog,
                        &mut collector,
                    )
                }
            })
        };
        let run_with_users = || {
            if answers.user_names().is_empty() {
                run_body()
            } else {
                engine::with_user_names(answers.user_names(), run_body)
            }
        };
        if answers.group_members().is_empty() {
            run_with_users()
        } else {
            engine::with_group_members(answers.group_members(), run_with_users)
        }
    });
    let part = |failure: &Failure| {
        failure
            .problems
            .first()
            .map_or(Part::Definition, |problem| problem.part)
    };
    match (stop, ran) {
        (Some(Stop::Needs(call)), ran) if allow_needs => Ok(TracedRound {
            round: Round::Needs {
                part: ran.err().as_ref().map_or(Part::Definition, part),
                call,
            },
            steps: Vec::new(),
            duration_us: 0,
            truncated: false,
        }),
        (Some(Stop::Needs(call)), ran) => {
            let message = format!(
                "{}: a plugin is called only by the server, on a schedule or plugin trigger",
                call.name()
            );
            let (mut steps, duration_us, mut truncated) = collector.into_parts();
            crate::trace::annotate_needs_call_failure_steps(
                &mut steps,
                &call.name(),
                &message,
                duration_us,
                &mut truncated,
            );
            Err(TracedFailure {
                failure: Failure::one(ran.err().as_ref().map_or(Part::Definition, part), message),
                steps,
                duration_us,
                truncated,
            })
        }
        (Some(Stop::Failed(why)), ran) => {
            if !collector.has_error_step() {
                let err_start = collector.begin_step();
                collector.finish_step(
                    err_start,
                    StepRecord {
                        node_id: None,
                        kind: TraceStepKind::Call,
                        label: "Plugin".to_owned(),
                        status: TraceStepStatus::Error,
                        branch: None,
                        input: None,
                        output: None,
                        error: Some(why.clone()),
                        extra_plugin_us: 0,
                    },
                );
            }
            let (steps, duration_us, truncated) = collector.into_parts();
            Err(TracedFailure {
                failure: Failure::one(ran.err().as_ref().map_or(Part::Definition, part), why),
                steps,
                duration_us,
                truncated,
            })
        }
        (None, Ok(outcome)) => {
            let (steps, duration_us, truncated) = collector.into_parts();
            Ok(TracedRound {
                round: Round::Done {
                    outcome,
                    made: answers.commands(catalog),
                },
                steps,
                duration_us,
                truncated,
            })
        }
        (None, Err(failure)) => {
            if !collector.has_error_step() {
                let msg = failure
                    .problems
                    .first()
                    .map_or_else(|| failure.to_string(), |p| p.message.clone());
                let err_start = collector.begin_step();
                collector.finish_step(
                    err_start,
                    StepRecord {
                        node_id: None,
                        kind: TraceStepKind::Write,
                        label: "Execution".to_owned(),
                        status: TraceStepStatus::Error,
                        branch: None,
                        input: None,
                        output: None,
                        error: Some(msg),
                        extra_plugin_us: 0,
                    },
                );
            }
            let (steps, duration_us, truncated) = collector.into_parts();
            Err(TracedFailure {
                failure,
                steps,
                duration_us,
                truncated,
            })
        }
    }
}
struct Lists<'a> {
    members: &'a Members,
    before: &'a Members,
}
#[expect(
    clippy::too_many_arguments,
    clippy::too_many_lines,
    reason = "executes legacy shape-1 automations with per-step tracing"
)]
fn run_checked(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    previous: &BTreeMap<Location, Option<Value>>,
    lists: &Lists<'_>,
    fired: &Fired,
    now: i64,
    catalog: &PluginCatalog,
    collector: &mut TraceCollector<'_>,
) -> Result<Outcome, Failure> {
    let members = lists.members;
    let values = Values { stored, previous };
    let read = |slot: &Slot| values.read(slot, false, false);
    let read_old = |slot: &Slot| values.read(slot, true, false);
    let read_member = |slot: &Slot| values.read(slot, false, true);
    let read_member_old = |slot: &Slot| values.read(slot, true, true);
    let object = |fields: &BTreeMap<String, Slot>, read: &dyn Fn(&Slot) -> Value| {
        Value::Object(
            fields
                .iter()
                .map(|(field, slot)| (field.clone(), read(slot)))
                .collect(),
        )
    };
    let variable = |name: &str, handle: &Handle, old: bool| {
        let read: &dyn Fn(&Slot) -> Value = if old { &read_old } else { &read };
        match handle {
            Handle::Property { .. } => handle.slot(None).map_or(Value::Null, |slot| read(&slot)),
            Handle::Object { fields, .. } => object(fields, read),
            Handle::List { .. } => {
                let now = members.get(name);
                let (held, read): (_, &dyn Fn(&Slot) -> Value) = if old {
                    (lists.before.get(name).or(now), &read_member_old)
                } else {
                    (now, &read_member)
                };
                Value::Array(
                    held.into_iter()
                        .flatten()
                        .map(|member| object(member, read))
                        .collect(),
                )
            }
        }
    };
    let old = Value::Object(
        automation
            .context
            .iter()
            .map(|(name, handle)| (name.clone(), variable(name, handle, true)))
            .collect(),
    );
    let handles = automation
        .context
        .iter()
        .map(|(name, handle)| (name.clone(), variable(name, handle, false), handle.ty()));
    let old_type = crate::dsl::Type::Record {
        fields: automation
            .context
            .iter()
            .map(|(name, handle)| (name.clone(), handle.ty()))
            .collect(),
    };
    let mut bindings = Bindings::values(handles, now, &fired.script_value(), (old, old_type))
        .map_err(|error| Failure::one(Part::Definition, error))?;
    let mut env = automation.env();
    engine::warm_engine();
    collector.reset_start();
    let trig_start = collector.begin_step();
    let trig_label = match fired {
        Fired::Changed { handle } => format!("When {handle} changes"),
        Fired::Added { handle, .. } => format!("When {handle} gains items"),
        Fired::Removed { handle, .. } => format!("When {handle} loses items"),
        Fired::Schedule => "Schedule".to_owned(),
        Fired::Plugin { trigger, .. } => format!("Plugin {trigger}"),
        Fired::BlockTrigger { handle, fired } => {
            let desc = TriggerRegistry::global()
                .find_by_trigger_kind(&fired.trigger_kind)
                .map(|(_, d)| d);
            match handle {
                Some(handle) => {
                    let suffix =
                        desc.map_or(fired.trigger_kind.as_str(), |d| d.summary_label.as_str());
                    format!("When {handle} {suffix}")
                }
                None => match fired.trigger_kind.as_str() {
                    crate::triggers::providers::poll::POLL_DEADLINE_KIND => {
                        "Poll deadline".to_owned()
                    }
                    crate::triggers::providers::recurring::RECURRING_TASK_DUE_KIND => {
                        "Recurring task due".to_owned()
                    }
                    _ => desc.map_or_else(|| fired.trigger_kind.clone(), |d| d.label.clone()),
                },
            }
        }
        Fired::Rules { .. } => "Trigger".to_owned(),
    };
    collector.finish_step(
        trig_start,
        StepRecord {
            node_id: None,
            kind: TraceStepKind::Trigger,
            label: trig_label,
            status: TraceStepStatus::Ok,
            branch: None,
            input: None,
            output: Some(fired.script_value()),
            error: None,
            extra_plugin_us: 0,
        },
    );
    let compile = |bindings: &Bindings, env: &crate::dsl::Env, part: Part, expression: &str| {
        let rewrite = crate::dsl::rewrite(expression, env, catalog);
        let ast = engine::compile(bindings, &rewrite.text)
            .map_err(|error| Failure::one(part, rewrite.written_message(expression, &error)))?;
        Ok::<_, Failure>(Compiled {
            ast,
            rewrite,
            written: expression.to_owned(),
        })
    };

    for (index, condition) in automation.conditions.iter().enumerate() {
        let part = Part::Condition(index);
        let start = collector.begin_step();
        let label = condition.trim().to_owned();
        crate::plugins::clear_step_calls();
        let compiled = match compile(&bindings, &env, part, condition) {
            Ok(c) => c,
            Err(failure) => {
                let msg = failure
                    .problems
                    .first()
                    .map_or_else(|| failure.to_string(), |p| p.message.clone());
                collector.finish_step(
                    start,
                    StepRecord {
                        node_id: None,
                        kind: TraceStepKind::Condition,
                        label,
                        status: TraceStepStatus::Error,
                        branch: None,
                        input: None,
                        output: None,
                        error: Some(msg),
                        extra_plugin_us: 0,
                    },
                );
                return Err(failure);
            }
        };
        let evaluated = engine::evaluate_value(&mut bindings, &compiled.ast)
            .map_err(|error| compiled.error(&error));
        let calls = crate::plugins::take_step_calls();
        let plugin_us = calls
            .iter()
            .map(|c| c.duration_us)
            .fold(0_u64, u64::saturating_add);
        let value = match evaluated {
            Ok(val) => val,
            Err(error) => {
                collector.finish_step(
                    start,
                    StepRecord {
                        node_id: None,
                        kind: TraceStepKind::Condition,
                        label,
                        status: TraceStepStatus::Error,
                        branch: None,
                        input: None,
                        output: None,
                        error: Some(error.clone()),
                        extra_plugin_us: plugin_us,
                    },
                );
                return Err(Failure::one(part, error));
            }
        };
        if value.as_float().is_ok_and(|number| !number.is_finite()) {
            collector.finish_step(
                start,
                StepRecord {
                    node_id: None,
                    kind: TraceStepKind::Condition,
                    label,
                    status: TraceStepStatus::Error,
                    branch: None,
                    input: None,
                    output: Some(dynamic_preview(&value)),
                    error: Some("is not a finite number".to_owned()),
                    extra_plugin_us: plugin_us,
                },
            );
            return Err(Failure::one(part, "is not a finite number"));
        }
        let held = crate::dsl::truthy(&value);
        collector.finish_step(
            start,
            StepRecord {
                node_id: None,
                kind: TraceStepKind::Condition,
                label,
                status: TraceStepStatus::Ok,
                branch: Some(if held {
                    TraceBranch::True
                } else {
                    TraceBranch::False
                }),
                input: None,
                output: Some(Value::Bool(held)),
                error: None,
                extra_plugin_us: plugin_us,
            },
        );
        if !held {
            return Ok(Outcome::Skipped { condition: index });
        }
    }
    let mut combined = Combined::default();
    let mut touched = BTreeSet::new();
    for (index, action) in automation.then.iter().enumerate() {
        let part = Part::Action(index);
        match action {
            Action::Set { handle, value } | Action::Append { handle, value } => {
                let append = matches!(action, Action::Append { .. });
                let kind = if append {
                    TraceStepKind::Append
                } else {
                    TraceStepKind::Set
                };
                let label = if append {
                    format!("Append to {handle}")
                } else {
                    format!("Set {handle}")
                };
                let start = collector.begin_step();
                crate::plugins::clear_step_calls();
                let compiled = match compile(&bindings, &env, part, value) {
                    Ok(c) => c,
                    Err(failure) => {
                        let msg = failure
                            .problems
                            .first()
                            .map_or_else(|| failure.to_string(), |p| p.message.clone());
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id: None,
                                kind,
                                label,
                                status: TraceStepStatus::Error,
                                branch: None,
                                input: None,
                                output: None,
                                error: Some(msg),
                                extra_plugin_us: 0,
                            },
                        );
                        return Err(failure);
                    }
                };
                let evaluated = engine::evaluate(&mut bindings, &compiled.ast)
                    .map_err(|error| compiled.error(&error));
                let calls = crate::plugins::take_step_calls();
                let plugin_us = calls
                    .iter()
                    .map(|c| c.duration_us)
                    .fold(0_u64, u64::saturating_add);
                let value = match evaluated {
                    Ok(val) => val,
                    Err(error) => {
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id: None,
                                kind,
                                label,
                                status: TraceStepStatus::Error,
                                branch: None,
                                input: None,
                                output: None,
                                error: Some(error.clone()),
                                extra_plugin_us: plugin_us,
                            },
                        );
                        return Err(Failure::one(part, error));
                    }
                };
                let Some(slot) = automation.slot_at(handle) else {
                    collector.finish_step(
                        start,
                        StepRecord {
                            node_id: None,
                            kind,
                            label,
                            status: TraceStepStatus::Error,
                            branch: None,
                            input: None,
                            output: Some(value),
                            error: Some("names no value".to_owned()),
                            extra_plugin_us: plugin_us,
                        },
                    );
                    return Err(Failure::one(part, "names no value"));
                };
                if let Err(msg) = combine_write(
                    automation,
                    stored,
                    PlannedTarget::Slot(slot),
                    append,
                    value.clone(),
                    &mut combined,
                    &mut touched,
                ) {
                    collector.finish_step(
                        start,
                        StepRecord {
                            node_id: None,
                            kind,
                            label,
                            status: TraceStepStatus::Error,
                            branch: None,
                            input: None,
                            output: Some(value),
                            error: Some(msg.clone()),
                            extra_plugin_us: plugin_us,
                        },
                    );
                    return Err(Failure::one(part, msg));
                }
                collector.finish_step(
                    start,
                    StepRecord {
                        node_id: None,
                        kind,
                        label,
                        status: TraceStepStatus::Ok,
                        branch: None,
                        input: None,
                        output: Some(json!({ "target": handle, "value": value })),
                        error: None,
                        extra_plugin_us: plugin_us,
                    },
                );
            }
            Action::ForEach { list, item, then } => {
                let start = collector.begin_step();
                let fail = |error: String| Failure::one(part, error);
                let Some(root) = crate::dsl::filtered_list(list) else {
                    collector.finish_step(
                        start,
                        StepRecord {
                            node_id: None,
                            kind: TraceStepKind::ForEach,
                            label: "For each".to_owned(),
                            status: TraceStepStatus::Error,
                            branch: None,
                            input: None,
                            output: None,
                            error: Some("goes through no list".to_owned()),
                            extra_plugin_us: 0,
                        },
                    );
                    return Err(fail("goes through no list".to_owned()));
                };
                let label = format!("For each in {root}");
                let Some(Handle::List { fields, .. }) = automation.context.get(&root) else {
                    let msg = format!("'{root}' is no list");
                    collector.finish_step(
                        start,
                        StepRecord {
                            node_id: None,
                            kind: TraceStepKind::ForEach,
                            label,
                            status: TraceStepStatus::Error,
                            branch: None,
                            input: None,
                            output: None,
                            error: Some(msg.clone()),
                            extra_plugin_us: 0,
                        },
                    );
                    return Err(fail(msg));
                };
                let item_type = crate::dsl::Type::Record {
                    fields: fields
                        .iter()
                        .map(|(name, slot)| (name.clone(), slot.ty()))
                        .collect(),
                };
                let list_type = crate::dsl::Type::list(Some(item_type.clone()));
                let kept = match compile(&bindings, &env, part, list) {
                    Ok(compiled) => compiled,
                    Err(failure) => {
                        let msg = failure
                            .problems
                            .first()
                            .map_or_else(|| failure.to_string(), |p| p.message.clone());
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id: None,
                                kind: TraceStepKind::ForEach,
                                label,
                                status: TraceStepStatus::Error,
                                branch: None,
                                input: Some(json!({ "list": root })),
                                output: None,
                                error: Some(msg),
                                extra_plugin_us: 0,
                            },
                        );
                        return Err(failure);
                    }
                };
                let mut item_env = env.clone();
                item_env.insert(item.clone(), item_type.clone());
                let asts = match bindings.with_name(item, |bindings| {
                    then.iter()
                        .map(|inner| {
                            compile(bindings, &item_env, part, inner.value().unwrap_or_default())
                        })
                        .collect::<Result<Vec<_>, _>>()
                }) {
                    Ok(compiled) => compiled,
                    Err(failure) => {
                        let msg = failure
                            .problems
                            .first()
                            .map_or_else(|| failure.to_string(), |p| p.message.clone());
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id: None,
                                kind: TraceStepKind::ForEach,
                                label,
                                status: TraceStepStatus::Error,
                                branch: None,
                                input: Some(json!({ "list": root })),
                                output: None,
                                error: Some(msg),
                                extra_plugin_us: 0,
                            },
                        );
                        return Err(failure);
                    }
                };
                let list_members = members.get(&root).map_or(&[][..], Vec::as_slice);
                let item_count = list_members.len();
                let mut matched_count: usize = 0;
                let mut write_count: usize = 0;
                let mut loop_plugin_us: u64 = 0;
                for (number, member) in list_members.iter().enumerate() {
                    let at = |error: String| fail(format!("item {}: {error}", number + 1));
                    let entry = object(member, &read_member);
                    crate::plugins::clear_step_calls();
                    let narrowed = bindings
                        .with(
                            &root,
                            &Value::Array(vec![entry.clone()]),
                            &list_type,
                            |bindings| kept.evaluate(bindings),
                        )
                        .map_err(at);
                    let calls = crate::plugins::take_step_calls();
                    loop_plugin_us = loop_plugin_us.saturating_add(
                        calls
                            .iter()
                            .map(|c| c.duration_us)
                            .fold(0_u64, u64::saturating_add),
                    );
                    let narrowed = match narrowed {
                        Ok(val) => val,
                        Err(failure) => {
                            let msg = failure
                                .problems
                                .first()
                                .map_or_else(|| failure.to_string(), |p| p.message.clone());
                            collector.finish_step(
                                start,
                                StepRecord {
                                    node_id: None,
                                    kind: TraceStepKind::ForEach,
                                    label,
                                    status: TraceStepStatus::Error,
                                    branch: None,
                                    input: Some(json!({ "list": root, "item_count": item_count })),
                                    output: None,
                                    error: Some(msg),
                                    extra_plugin_us: loop_plugin_us,
                                },
                            );
                            return Err(failure);
                        }
                    };
                    if !matches!(&narrowed, Value::Array(items) if !items.is_empty()) {
                        continue;
                    }
                    matched_count += 1;
                    crate::plugins::clear_step_calls();
                    let values = bindings
                        .with(item, &entry, &item_type, |bindings| {
                            asts.iter()
                                .map(|compiled| compiled.evaluate(bindings))
                                .collect::<Result<Vec<_>, _>>()
                        })
                        .map_err(at);
                    let calls = crate::plugins::take_step_calls();
                    loop_plugin_us = loop_plugin_us.saturating_add(
                        calls
                            .iter()
                            .map(|c| c.duration_us)
                            .fold(0_u64, u64::saturating_add),
                    );
                    let values = match values {
                        Ok(val) => val,
                        Err(failure) => {
                            let msg = failure
                                .problems
                                .first()
                                .map_or_else(|| failure.to_string(), |p| p.message.clone());
                            collector.finish_step(
                                start,
                                StepRecord {
                                    node_id: None,
                                    kind: TraceStepKind::ForEach,
                                    label,
                                    status: TraceStepStatus::Error,
                                    branch: None,
                                    input: Some(json!({ "list": root, "item_count": item_count })),
                                    output: None,
                                    error: Some(msg),
                                    extra_plugin_us: loop_plugin_us,
                                },
                            );
                            return Err(failure);
                        }
                    };
                    for (inner, value) in then.iter().zip(values) {
                        let handle = inner.handle().unwrap_or_default();
                        let Some(slot) = (match split_path(handle) {
                            (name, Some(field)) if name == item => member.get(field).cloned(),
                            _ => automation.slot_at(handle),
                        }) else {
                            let failure = at(format!("'{handle}' names no value"));
                            let msg = failure
                                .problems
                                .first()
                                .map_or_else(|| failure.to_string(), |p| p.message.clone());
                            collector.finish_step(
                                start,
                                StepRecord {
                                    node_id: None,
                                    kind: TraceStepKind::ForEach,
                                    label,
                                    status: TraceStepStatus::Error,
                                    branch: None,
                                    input: Some(json!({ "list": root, "item_count": item_count })),
                                    output: None,
                                    error: Some(msg),
                                    extra_plugin_us: loop_plugin_us,
                                },
                            );
                            return Err(failure);
                        };
                        if let Err(msg) = combine_write(
                            automation,
                            stored,
                            PlannedTarget::Slot(slot),
                            matches!(inner, Action::Append { .. }),
                            value,
                            &mut combined,
                            &mut touched,
                        ) {
                            collector.finish_step(
                                start,
                                StepRecord {
                                    node_id: None,
                                    kind: TraceStepKind::ForEach,
                                    label,
                                    status: TraceStepStatus::Error,
                                    branch: None,
                                    input: Some(json!({ "list": root, "item_count": item_count })),
                                    output: None,
                                    error: Some(msg.clone()),
                                    extra_plugin_us: loop_plugin_us,
                                },
                            );
                            return Err(Failure::one(part, msg));
                        }
                        write_count += 1;
                    }
                }
                collector.finish_step(
                    start,
                    StepRecord {
                        node_id: None,
                        kind: TraceStepKind::ForEach,
                        label,
                        status: TraceStepStatus::Ok,
                        branch: None,
                        input: Some(json!({ "list": root, "item_count": item_count })),
                        output: Some(json!({
                            "matched_count": matched_count,
                            "write_count": write_count,
                        })),
                        error: None,
                        extra_plugin_us: loop_plugin_us,
                    },
                );
            }
            Action::Call { value, name } => {
                let start = collector.begin_step();
                crate::plugins::clear_step_calls();
                let compiled = match compile(&bindings, &env, part, value) {
                    Ok(compiled) => compiled,
                    Err(failure) => {
                        let msg = failure
                            .problems
                            .first()
                            .map_or_else(|| failure.to_string(), |p| p.message.clone());
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id: None,
                                kind: TraceStepKind::Call,
                                label: value.trim().to_owned(),
                                status: TraceStepStatus::Error,
                                branch: None,
                                input: None,
                                output: None,
                                error: Some(msg),
                                extra_plugin_us: 0,
                            },
                        );
                        return Err(failure);
                    }
                };
                let evaluated = crate::plugins::in_call_action(|| {
                    engine::evaluate_value(&mut bindings, &compiled.ast)
                })
                .map_err(|error| compiled.error(&error));
                let calls = crate::plugins::take_step_calls();
                let plugin_us = calls
                    .iter()
                    .map(|c| c.duration_us)
                    .fold(0_u64, u64::saturating_add);
                let label = calls
                    .first()
                    .map_or_else(|| value.trim().to_owned(), |c| c.display_name.clone());
                let step_input = calls
                    .first()
                    .filter(|c| !c.params.is_empty())
                    .map(|c| Value::Object(c.params.clone().into_iter().collect()));
                match evaluated {
                    Err(error) => {
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id: None,
                                kind: TraceStepKind::Call,
                                label,
                                status: TraceStepStatus::Error,
                                branch: None,
                                input: step_input,
                                output: None,
                                error: Some(error.clone()),
                                extra_plugin_us: plugin_us,
                            },
                        );
                        return Err(Failure::one(part, error));
                    }
                    Ok(answer) => {
                        let output_preview = calls
                            .first()
                            .and_then(|c| c.output.clone())
                            .unwrap_or_else(|| dynamic_preview(&answer));
                        if let Some(name) = name {
                            bindings.bind(name, answer);
                            env.insert(name.clone(), compiled.rewrite.ty);
                        }
                        collector.finish_step(
                            start,
                            StepRecord {
                                node_id: None,
                                kind: TraceStepKind::Call,
                                label,
                                status: TraceStepStatus::Ok,
                                branch: None,
                                input: step_input,
                                output: Some(output_preview),
                                error: None,
                                extra_plugin_us: plugin_us,
                            },
                        );
                    }
                }
            }
        }
    }

    Ok(Outcome::Ran {
        writes: combined.writes(None, None),
    })
}
fn validate_table_row(value: Value, fields: &BTreeMap<String, Slot>) -> Result<Value, String> {
    let Value::Object(mut map) = value else {
        return Err("needs an object matching a table row".to_owned());
    };
    let mut normalized = serde_json::Map::new();
    for (dsl_key, slot) in fields {
        let col_id = slot.name.trim();
        if col_id.is_empty() {
            continue;
        }
        let by_key = map.remove(dsl_key);
        let by_id = if col_id != dsl_key {
            map.remove(col_id)
        } else {
            None
        };
        if by_key.is_some() && by_id.is_some() {
            return Err(format!("sets column '{dsl_key}' more than once"));
        }
        let raw = by_key.or(by_id);
        if let Some(raw_val) = raw
            && let Some(typed_cell) =
                values::cell_value(slot.value_type, slot.item_type, None, raw_val)?
        {
            normalized.insert(col_id.to_owned(), typed_cell);
        }
    }
    if let Some(unknown) = map.keys().next() {
        return Err(format!("has no column '{unknown}'"));
    }
    Ok(Value::Object(normalized))
}

fn validate_comment_append(value: Value) -> Result<Value, String> {
    let (raw_body, raw_reply_to) = match value {
        Value::String(text) => (text, None),
        Value::Object(map) => {
            let mut body: Option<String> = None;
            let mut reply_to: Option<String> = None;
            for (key, field_val) in map {
                match key.as_str() {
                    "body" => match field_val {
                        Value::String(text) => body = Some(text),
                        _ => return Err("needs 'body' to be text".to_owned()),
                    },
                    "reply_to" => match field_val {
                        Value::String(text) => {
                            let trimmed = text.trim().to_owned();
                            if !trimmed.is_empty() {
                                reply_to = Some(trimmed);
                            }
                        }
                        Value::Null => {}
                        _ => return Err("needs 'reply_to' to be text".to_owned()),
                    },
                    other => {
                        return Err(format!(
                            "has no field '{other}' (posting a comment accepts 'body' and optional 'reply_to')"
                        ));
                    }
                }
            }
            let Some(body) = body else {
                return Err("needs a 'body' text field".to_owned());
            };
            (body, reply_to)
        }
        _ => {
            return Err(
                "needs text or an object matching { body, reply_to? } to post a comment".to_owned(),
            );
        }
    };
    let body = if let Some(marked) = engine::rich_template_for(&raw_body)
        && let Some(html) = engine::template_to_comment_html(&marked)
    {
        html
    } else {
        raw_body.trim().to_owned()
    };
    let plain = crate::poll_deadline::comment_body_plain_text(&body);
    if body.is_empty() || plain.is_empty() {
        return Err("comment body must not be empty".to_owned());
    }
    if plain.chars().count() > MAX_COMMENT_BODY_CHARS
        || body.chars().count() > MAX_COMMENT_HTML_CHARS
    {
        return Err(format!(
            "comment body exceeds maximum length of {MAX_COMMENT_BODY_CHARS} characters"
        ));
    }
    let mut normalized = serde_json::Map::new();
    normalized.insert("body".to_owned(), Value::String(body));
    if let Some(reply) = raw_reply_to {
        normalized.insert("reply_to".to_owned(), Value::String(reply));
    }
    Ok(Value::Object(normalized))
}

fn validate_checklist_entry(value: Value) -> Result<Value, String> {
    let Value::Object(map) = value else {
        return Err("needs an object matching a checklist entry ({ label, checked })".to_owned());
    };
    let mut label = String::new();
    let mut checked = false;
    for (key, field_val) in map {
        match key.as_str() {
            "label" => match field_val {
                Value::String(text) => label = text,
                Value::Null => {}
                _ => return Err("needs 'label' to be text".to_owned()),
            },
            "checked" => match field_val {
                Value::Bool(tick) => checked = tick,
                Value::Null => {}
                _ => return Err("needs 'checked' to be true or false".to_owned()),
            },
            other => {
                return Err(format!(
                    "has no field '{other}' (a checklist entry has 'label' and 'checked')"
                ));
            }
        }
    }
    if let Some(marked) = engine::rich_template_for(&label)
        && let Some(xml) = engine::template_to_richtext_xml(&marked)
    {
        label = xml;
    }
    Ok(serde_json::json!({ "label": label, "checked": checked }))
}
#[derive(Default)]
pub(crate) struct Combined {
    working: BTreeMap<Location, Option<Value>>,
    order: Vec<Location>,
    ordered: BTreeSet<Location>,
    poll_closed_locations: BTreeSet<Location>,
    appended_entries: Vec<Write>,
    notifications: Vec<EmittedNotification>,
    pub(crate) trigger_block_id: Option<String>,
}

impl Combined {
    pub(crate) const fn appended_entry_count(&self) -> usize {
        self.appended_entries.len()
    }
    pub(crate) const fn notification_count(&self) -> usize {
        self.notifications.len()
    }
    pub(crate) fn push_notification(
        &mut self,
        notification: EmittedNotification,
    ) -> Result<(), String> {
        if self.notifications.len() >= MAX_RUN_NOTIFICATIONS {
            return Err(format!(
                "an automation run sends at most {MAX_RUN_NOTIFICATIONS} notifications"
            ));
        }
        self.notifications.push(notification);
        Ok(())
    }
    pub(crate) fn notifications(
        &self,
        range: Option<std::ops::Range<usize>>,
    ) -> Vec<EmittedNotification> {
        match range {
            Some(range) => self.notifications[range].to_vec(),
            None => self.notifications.clone(),
        }
    }
    pub(crate) fn writes(
        &self,
        only: Option<&BTreeSet<Location>>,
        entries: Option<std::ops::Range<usize>>,
    ) -> Vec<Write> {
        let mut out: Vec<Write> = self
            .order
            .iter()
            .filter(|location| only.is_none_or(|only| only.contains(*location)))
            .filter_map(|location| {
                let set_poll_closed = self.poll_closed_locations.contains(location);
                Some(Write {
                    document: location.document.clone(),
                    block: location.block.clone(),
                    property: location.property.clone(),
                    value: self.working.get(location)?.clone(),
                    append_entry: false,
                    replace_checklist: false,
                    replace_table: false,
                    append_comment: false,
                    set_poll_closed,
                    append_recurring_task: false,
                })
            })
            .collect();
        match entries {
            Some(range) => out.extend(self.appended_entries[range].iter().cloned()),
            None => out.extend(self.appended_entries.iter().cloned()),
        }
        out
    }
}
const MAX_PENDING_ENTRY_WRITES: usize = MAX_MEMBERS * 4;

fn pending_member_count_for_block(combined: &Combined, block: &str) -> usize {
    let mut count = 0_usize;
    for write in &combined.appended_entries {
        if write.block.as_deref() != Some(block) {
            continue;
        }
        if write.replace_checklist || write.replace_table {
            count = write
                .value
                .as_ref()
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
        } else {
            count = count.saturating_add(1);
        }
    }
    count
}

fn check_pending_entry_write_cap(combined: &Combined) -> Result<(), String> {
    if combined.appended_entries.len() >= MAX_PENDING_ENTRY_WRITES {
        return Err(format!(
            "an automation run queues at most {MAX_PENDING_ENTRY_WRITES} list writes"
        ));
    }
    Ok(())
}

#[expect(
    clippy::too_many_lines,
    reason = "validates and merges every PlannedTarget variant"
)]
pub(crate) fn combine_write(
    automation: &Automation,
    stored: &BTreeMap<Location, Value>,
    target: PlannedTarget,
    append: bool,
    value: Value,
    combined: &mut Combined,
    touched: &mut BTreeSet<Location>,
) -> Result<(), String> {
    let slot = match target {
        PlannedTarget::ChecklistEntry { block, location } => {
            check_pending_entry_write_cap(combined)?;
            if pending_member_count_for_block(combined, &block) >= MAX_MEMBERS {
                return Err(format!(
                    "'{}' cannot add more than {MAX_MEMBERS} entries in one run",
                    automation.location_label(&location)
                ));
            }
            let entry = validate_checklist_entry(value)
                .map_err(|error| format!("'{}' {error}", automation.location_label(&location)))?;
            combined.appended_entries.push(Write {
                document: None,
                block: Some(block),
                property: String::new(),
                value: Some(entry),
                append_entry: true,
                replace_checklist: false,
                replace_table: false,
                append_comment: false,
                set_poll_closed: false,
                append_recurring_task: false,
            });
            return Ok(());
        }
        PlannedTarget::ChecklistReplace { block, location } => {
            check_pending_entry_write_cap(combined)?;
            let raw_items = match value {
                Value::Array(items) => items,
                Value::Null => Vec::new(),
                _ => {
                    return Err(format!(
                        "'{}' needs a list of checklist entries ({{ label, checked }})",
                        automation.location_label(&location)
                    ));
                }
            };
            if raw_items.len() > MAX_MEMBERS {
                return Err(format!(
                    "'{}' cannot hold more than {MAX_MEMBERS} entries",
                    automation.location_label(&location)
                ));
            }
            let mut entries = Vec::with_capacity(raw_items.len());
            for item in raw_items {
                let entry = validate_checklist_entry(item).map_err(|error| {
                    format!("'{}' {error}", automation.location_label(&location))
                })?;
                entries.push(entry);
            }
            combined.appended_entries.push(Write {
                document: None,
                block: Some(block),
                property: String::new(),
                value: Some(Value::Array(entries)),
                append_entry: false,
                replace_checklist: true,
                replace_table: false,
                append_comment: false,
                set_poll_closed: false,
                append_recurring_task: false,
            });
            return Ok(());
        }
        PlannedTarget::TableReplace {
            block,
            location,
            fields,
        } => {
            check_pending_entry_write_cap(combined)?;
            let raw_items = match value {
                Value::Array(items) => items,
                Value::Null => Vec::new(),
                _ => {
                    return Err(format!(
                        "'{}' needs a list of table rows",
                        automation.location_label(&location)
                    ));
                }
            };
            if raw_items.len() > MAX_MEMBERS {
                return Err(format!(
                    "'{}' cannot hold more than {MAX_MEMBERS} rows",
                    automation.location_label(&location)
                ));
            }
            let mut rows = Vec::with_capacity(raw_items.len());
            for item in raw_items {
                let row = validate_table_row(item, &fields).map_err(|error| {
                    format!("'{}' {error}", automation.location_label(&location))
                })?;
                rows.push(row);
            }
            combined.appended_entries.push(Write {
                document: None,
                block: Some(block),
                property: String::new(),
                value: Some(Value::Array(rows)),
                append_entry: false,
                replace_checklist: false,
                replace_table: true,
                append_comment: false,
                set_poll_closed: false,
                append_recurring_task: false,
            });
            return Ok(());
        }
        PlannedTarget::CommentAppend { block, location } => {
            check_pending_entry_write_cap(combined)?;
            if pending_member_count_for_block(combined, &block) >= MAX_MEMBERS {
                return Err(format!(
                    "'{}' cannot add more than {MAX_MEMBERS} comments in one run",
                    automation.location_label(&location)
                ));
            }
            let comment = validate_comment_append(value)
                .map_err(|error| format!("'{}' {error}", automation.location_label(&location)))?;
            combined.appended_entries.push(Write {
                document: None,
                block: Some(block),
                property: String::new(),
                value: Some(comment),
                append_entry: false,
                replace_checklist: false,
                replace_table: false,
                append_comment: true,
                set_poll_closed: false,
                append_recurring_task: false,
            });
            return Ok(());
        }
        PlannedTarget::RecurringTaskAppend { block, location } => {
            check_pending_entry_write_cap(combined)?;
            if pending_member_count_for_block(combined, &block) >= MAX_MEMBERS {
                return Err(format!(
                    "'{}' cannot add more than {MAX_MEMBERS} tasks in one run",
                    automation.location_label(&location)
                ));
            }
            let task = crate::recurring::validate_recurring_task_append(&value)
                .map_err(|error| format!("'{}' {error}", automation.location_label(&location)))?;
            combined.appended_entries.push(Write {
                document: None,
                block: Some(block),
                property: String::new(),
                value: Some(task),
                append_entry: false,
                replace_checklist: false,
                replace_table: false,
                append_comment: false,
                set_poll_closed: false,
                append_recurring_task: true,
            });
            return Ok(());
        }
        PlannedTarget::RecurringTaskField {
            block,
            field,
            location,
        } => {
            let whole = Location::field(block, field.clone());
            let current = combined
                .working
                .get(&whole)
                .cloned()
                .unwrap_or_else(|| stored.get(&whole).cloned());
            let (_, normalized) = crate::recurring::validate_recurring_task_field_write(
                &field,
                &value,
                current.as_ref(),
                append,
            )
            .map_err(|error| format!("'{}' {error}", automation.location_label(&location)))?;
            if combined.ordered.insert(whole.clone()) {
                combined.order.push(whole.clone());
            }
            touched.insert(whole.clone());
            combined.working.insert(whole, Some(normalized));
            return Ok(());
        }
        PlannedTarget::PollClosed { block, location } => {
            if append {
                return Err(format!(
                    "'{}' is a field of a poll: it is set, not added to",
                    automation.location_label(&location)
                ));
            }
            let Value::Bool(closed) = value else {
                return Err(format!(
                    "'{}' holds a boolean (true or false)",
                    automation.location_label(&location)
                ));
            };
            let whole = Location::field(block, "closed".to_owned());
            if combined.ordered.insert(whole.clone()) {
                combined.order.push(whole.clone());
            }
            combined.poll_closed_locations.insert(whole.clone());
            touched.insert(whole.clone());
            combined.working.insert(whole, Some(Value::Bool(closed)));
            return Ok(());
        }
        PlannedTarget::Slot(slot) => slot,
    };
    let value = if !append
        && slot.is_entry_field()
        && slot.name.trim() == "label"
        && let Value::String(ref text) = value
        && let Some(marked) = engine::rich_template_for(text)
        && let Some(xml) = engine::template_to_richtext_xml(&marked)
    {
        Value::String(xml)
    } else {
        value
    };
    let location = slot.location();
    let whole = location.whole();
    let current = combined
        .working
        .get(&whole)
        .cloned()
        .unwrap_or_else(|| stored.get(&whole).cloned());
    let at = values::value_at(current.as_ref(), &location.path);
    let property = location
        .path
        .is_empty()
        .then_some(location.property.as_str());
    let next = if slot.is_bare_block_field() {
        if append {
            Err("is a field of a block: it is set, not added to".to_owned())
        } else {
            values::field_value(slot.value_type, current.as_ref(), value).map(Some)
        }
    } else if slot.is_typed_cell() && location.path.is_empty() {
        if append {
            values::cell_appended_value(slot.value_type, slot.item_type, at, value).map(Some)
        } else {
            values::cell_value(slot.value_type, slot.item_type, at, value)
        }
    } else if append {
        values::appended_value(at, value).map(Some)
    } else {
        values::stored_value(property, at, value)
    }
    .and_then(|entry| values::with_value_at(current.as_ref(), &location.path, entry))
    .map_err(|error| format!("'{}' {error}", automation.location_label(&location)))?;
    if combined.ordered.insert(whole.clone()) {
        combined.order.push(whole.clone());
    }
    touched.insert(whole.clone());
    combined.working.insert(whole, next);
    Ok(())
}
fn check_members(automation: &Automation, members: &Members) -> Result<(), Failure> {
    for (name, list) in members {
        let Some((index, (_, handle))) = automation
            .context
            .iter()
            .enumerate()
            .find(|(_, (handle_name, _))| *handle_name == name)
        else {
            return Err(Failure::one(
                Part::Definition,
                format!("'{name}' is no list of this automation"),
            ));
        };
        let Handle::List { fields, .. } = handle else {
            return Err(Failure::one(
                Part::Context(index),
                format!("'{name}' is no list"),
            ));
        };
        if list.len() > MAX_MEMBERS {
            return Err(Failure::one(
                Part::Context(index),
                format!("'{name}' holds more than {MAX_MEMBERS} items"),
            ));
        }
        for member in list {
            if member.len() != fields.len()
                || fields.keys().any(|field| !member.contains_key(field))
            {
                return Err(Failure::one(
                    Part::Context(index),
                    format!("an item of '{name}' has not the list's fields"),
                ));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn table_row_rejects_duplicate_dsl_key_and_col_id() {
        let fields = BTreeMap::from([(
            "v_col_1".to_owned(),
            Slot {
                name: "col_1".to_owned(),
                document: None,
                block: None,
                value_type: Some(crate::ValueType::String),
                item_type: None,
                path: Vec::new(),
                typed: true,
            },
        )]);
        let err = validate_table_row(json!({ "v_col_1": "a", "col_1": "b" }), &fields).unwrap_err();
        assert!(err.contains("more than once"), "{err}");
    }

    #[test]
    fn combined_member_limit_accounts_for_replace_and_append() {
        let auto = Automation::default();
        let stored = BTreeMap::new();
        let mut combined = Combined::default();
        let mut touched = BTreeSet::new();
        let loc = Location {
            list: Some("cl-1".to_owned()),
            ..Location::property(None, String::new())
        };
        let entries: Vec<Value> = (0..MAX_MEMBERS)
            .map(|i| json!({ "label": format!("item {i}"), "checked": false }))
            .collect();
        combine_write(
            &auto,
            &stored,
            PlannedTarget::ChecklistReplace {
                block: "cl-1".to_owned(),
                location: loc.clone(),
            },
            false,
            Value::Array(entries),
            &mut combined,
            &mut touched,
        )
        .unwrap();
        let err = combine_write(
            &auto,
            &stored,
            PlannedTarget::ChecklistEntry {
                block: "cl-1".to_owned(),
                location: loc,
            },
            true,
            json!({ "label": "extra", "checked": false }),
            &mut combined,
            &mut touched,
        )
        .unwrap_err();
        assert!(err.contains("more than"), "{err}");
    }

    #[test]
    fn combined_member_limit_is_tracked_per_block_and_resets_on_replace() {
        let auto = Automation::default();
        let stored = BTreeMap::new();
        let make_checklist = |count: usize| -> Value {
            Value::Array(
                (0..count)
                    .map(|i| json!({ "label": format!("item {i}"), "checked": false }))
                    .collect(),
            )
        };
        let loc_for = |id: &str| Location {
            list: Some(id.to_owned()),
            ..Location::property(None, String::new())
        };
        let table_fields = BTreeMap::from([(
            "v_col_1".to_owned(),
            Slot {
                name: "col_1".to_owned(),
                document: None,
                block: None,
                value_type: Some(crate::ValueType::String),
                item_type: None,
                path: Vec::new(),
                typed: true,
            },
        )]);

        let mut combined = Combined::default();
        let mut touched = BTreeSet::new();
        combine_write(
            &auto,
            &stored,
            PlannedTarget::ChecklistReplace {
                block: "cl-a".to_owned(),
                location: loc_for("cl-a"),
            },
            false,
            make_checklist(900),
            &mut combined,
            &mut touched,
        )
        .unwrap();
        combine_write(
            &auto,
            &stored,
            PlannedTarget::ChecklistReplace {
                block: "cl-a".to_owned(),
                location: loc_for("cl-a"),
            },
            false,
            make_checklist(200),
            &mut combined,
            &mut touched,
        )
        .unwrap();
        assert_eq!(pending_member_count_for_block(&combined, "cl-a"), 200);

        let mut combined = Combined::default();
        combine_write(
            &auto,
            &stored,
            PlannedTarget::ChecklistReplace {
                block: "cl-a".to_owned(),
                location: loc_for("cl-a"),
            },
            false,
            make_checklist(600),
            &mut combined,
            &mut touched,
        )
        .unwrap();
        let rows: Vec<Value> = (0..600)
            .map(|i| json!({ "v_col_1": format!("row {i}") }))
            .collect();
        combine_write(
            &auto,
            &stored,
            PlannedTarget::TableReplace {
                block: "tbl-b".to_owned(),
                location: loc_for("tbl-b"),
                fields: table_fields,
            },
            false,
            Value::Array(rows),
            &mut combined,
            &mut touched,
        )
        .unwrap();
        assert_eq!(pending_member_count_for_block(&combined, "cl-a"), 600);
        assert_eq!(pending_member_count_for_block(&combined, "tbl-b"), 600);

        let mut combined = Combined::default();
        combine_write(
            &auto,
            &stored,
            PlannedTarget::ChecklistEntry {
                block: "cl-a".to_owned(),
                location: loc_for("cl-a"),
            },
            true,
            json!({ "label": "before replace", "checked": false }),
            &mut combined,
            &mut touched,
        )
        .unwrap();
        combine_write(
            &auto,
            &stored,
            PlannedTarget::ChecklistReplace {
                block: "cl-a".to_owned(),
                location: loc_for("cl-a"),
            },
            false,
            make_checklist(MAX_MEMBERS),
            &mut combined,
            &mut touched,
        )
        .unwrap();
        assert_eq!(
            pending_member_count_for_block(&combined, "cl-a"),
            MAX_MEMBERS
        );

        let mut combined = Combined::default();
        combine_write(
            &auto,
            &stored,
            PlannedTarget::ChecklistReplace {
                block: "cl-a".to_owned(),
                location: loc_for("cl-a"),
            },
            false,
            make_checklist(900),
            &mut combined,
            &mut touched,
        )
        .unwrap();
        for i in 0..100 {
            combine_write(
                &auto,
                &stored,
                PlannedTarget::ChecklistEntry {
                    block: "cl-a".to_owned(),
                    location: loc_for("cl-a"),
                },
                true,
                json!({ "label": format!("added {i}"), "checked": false }),
                &mut combined,
                &mut touched,
            )
            .unwrap();
        }
        let err = combine_write(
            &auto,
            &stored,
            PlannedTarget::ChecklistEntry {
                block: "cl-a".to_owned(),
                location: loc_for("cl-a"),
            },
            true,
            json!({ "label": "overflow", "checked": false }),
            &mut combined,
            &mut touched,
        )
        .unwrap_err();
        assert!(err.contains("more than"), "{err}");

        let mut combined = Combined::default();
        for _ in 0..MAX_PENDING_ENTRY_WRITES {
            combine_write(
                &auto,
                &stored,
                PlannedTarget::ChecklistReplace {
                    block: "cl-a".to_owned(),
                    location: loc_for("cl-a"),
                },
                false,
                Value::Array(Vec::new()),
                &mut combined,
                &mut touched,
            )
            .unwrap();
        }
        let cap_err = combine_write(
            &auto,
            &stored,
            PlannedTarget::ChecklistReplace {
                block: "cl-a".to_owned(),
                location: loc_for("cl-a"),
            },
            false,
            Value::Array(Vec::new()),
            &mut combined,
            &mut touched,
        )
        .unwrap_err();
        assert!(cap_err.contains("at most"), "{cap_err}");
    }
}
