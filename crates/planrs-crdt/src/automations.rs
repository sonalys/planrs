use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::Ordering;

use serde::Serialize;
use serde_json::Value;
use yrs::types::EntryChange;
use yrs::{Any, Array, Map, ReadTxn, Transact};

use crate::blocks::{
    BlockWrite, ShownBlocks, automation_field_value, field_key, field_kind, field_write,
    keep_changed_labels, page_block_id, split_field_key,
};
use crate::labels::{
    LABEL_FIELD, label_doc, label_element, label_xml, parsed_label, root_labels, write_label,
};
use crate::shape::{PAGE_KEYS_BY_NAME, STRUCTURAL_PROPERTY_KEYS};
use crate::{
    CrdtDocument, CrdtError, any_to_json, check_bounded_any, check_js_integers, json_to_any, lock,
    property_ids, rich_text_bridge, trim_property_name,
};
pub const AUTOMATIONS_ROOT: &str = "map:automations";
pub const MAX_AUTOMATIONS: usize = 64;
pub const MAX_AUTOMATION_ENTRY_BYTES: usize = 512 * 1024;
pub const MAX_AUTOMATION_KEY_BYTES: usize = 1_024;
pub(crate) const BLOCK_PLUGIN_TRIGGER_UNKNOWN: u8 = 0;
const BLOCK_PLUGIN_TRIGGER_FALSE: u8 = 1;
const BLOCK_PLUGIN_TRIGGER_TRUE: u8 = 2;

fn handle_is_block_dependent(handle: &planrs_automation::Handle) -> bool {
    match handle {
        planrs_automation::Handle::Property { block, .. } => block.is_some(),
        planrs_automation::Handle::Object { fields, .. } => {
            fields.values().any(|slot| slot.block.is_some())
        }
        planrs_automation::Handle::List { .. } => true,
    }
}

fn expr_mentions_ident(expr: &str, ident: &str) -> bool {
    if ident.is_empty() {
        return false;
    }
    let bytes = expr.as_bytes();
    let is_ident_byte = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    let mut offset = 0;
    while let Some(pos) = expr[offset..].find(ident) {
        let start = offset + pos;
        let end = start + ident.len();
        let before_ok = start == 0 || !is_ident_byte(bytes[start - 1]);
        let after_ok = end == bytes.len() || !is_ident_byte(bytes[end]);
        if before_ok && after_ok {
            return true;
        }
        offset = start + expr[start..].chars().next().map_or(1, char::len_utf8);
    }
    false
}

fn plugin_trigger_arg_is_block_dependent(
    arg: &str,
    context: &BTreeMap<String, planrs_automation::Handle>,
) -> bool {
    if planrs_automation::dsl::scan(arg).iter().any(|found| {
        matches!(
            found.what,
            planrs_automation::dsl::What::Value(planrs_automation::dsl::Address {
                at: planrs_automation::dsl::At::Block { .. }
                    | planrs_automation::dsl::At::Field { .. }
                    | planrs_automation::dsl::At::Row { .. }
                    | planrs_automation::dsl::At::Cell { .. },
                ..
            })
        )
    }) {
        return true;
    }
    context.iter().any(|(name, handle)| {
        planrs_automation::dsl::value_chip(name).is_none()
            && handle_is_block_dependent(handle)
            && expr_mentions_ident(arg, name)
    })
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AutomationRun {
    pub automation: String,
    pub name: String,
    #[serde(flatten)]
    pub result: AutomationResult,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "result", rename_all = "snake_case")]
pub enum AutomationResult {
    Ran {
        changed: Vec<String>,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        made: Vec<planrs_automation::plugins::PluginCall>,
    },
    Skipped {
        condition: usize,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        made: Vec<planrs_automation::plugins::PluginCall>,
    },
    Rules {
        rules: Vec<planrs_automation::RuleRun>,
        changed: Vec<String>,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        made: Vec<planrs_automation::plugins::PluginCall>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        notifications: Vec<planrs_automation::EmittedNotification>,
    },
    Failed {
        message: String,
    },
    NeedsCall {
        call: planrs_automation::plugins::PluginCall,
        #[serde(flatten)]
        part: planrs_automation::Part,
    },
}
#[derive(Clone, Copy)]
pub enum TriggerInvocation<'a> {
    BlockScheduled {
        owner_kind: planrs_automation::TriggerOwnerKind,
        owner_id: &'a str,
        trigger_kind: &'a str,
        slot_key: &'a str,
        expected_occurrence_key: Option<&'a str>,
        writers: Option<&'a [String]>,
        external_properties: Option<&'a BTreeMap<String, serde_json::Map<String, Value>>>,
    },
    Plugin {
        installation_id: &'a str,
        trigger: &'a str,
        inputs_json: &'a str,
        payload: &'a Value,
    },
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EntryBlock {
    pub id: String,
    #[serde(rename = "type")]
    pub block_type: String,
}
pub(crate) type EntriesView = BTreeMap<String, Vec<EntryBlock>>;
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct LocalChanges {
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub properties: BTreeMap<String, Option<Value>>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub fields: BTreeMap<String, BTreeMap<String, Option<Value>>>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub labels: BTreeMap<String, Option<String>>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub inside: BTreeMap<String, Vec<EntryBlock>>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub blocks: BTreeMap<String, Option<Value>>,
    #[serde(skip_serializing_if = "BTreeSet::is_empty")]
    pub automations: BTreeSet<String>,
}

impl LocalChanges {
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.properties.is_empty()
            && self.fields.is_empty()
            && self.labels.is_empty()
            && self.inside.is_empty()
            && self.blocks.is_empty()
    }
    pub fn merge(&mut self, later: Self) {
        for (name, before) in later.properties {
            self.properties.entry(name).or_insert(before);
        }
        for (block, fields) in later.fields {
            let held = self.fields.entry(block).or_default();
            for (field, before) in fields {
                held.entry(field).or_insert(before);
            }
        }
        for (entry, before) in later.labels {
            self.labels.entry(entry).or_insert(before);
        }
        for (block, before) in later.inside {
            self.inside.entry(block).or_insert(before);
        }
        for (block, before) in later.blocks {
            self.blocks.entry(block).or_insert(before);
        }
        self.automations.extend(later.automations);
    }
    fn touch(&self, slot: &planrs_automation::Slot) -> bool {
        let location = slot.location();
        match (&location.document, &location.block) {
            (None, None) => self.properties.contains_key(&location.property),
            (None, Some(block)) => {
                self.fields
                    .get(block)
                    .is_some_and(|fields| fields.contains_key(&location.property))
                    || (location.property == LABEL_FIELD && self.labels.contains_key(block))
            }
            (Some(_), _) => false,
        }
    }
}
#[derive(Debug, Default)]
pub(crate) struct Tracked {
    pub(crate) properties: BTreeMap<String, Option<Value>>,
    pub(crate) fields: BTreeMap<String, BTreeMap<String, Option<Value>>>,
    pub(crate) blocks: BTreeMap<String, Option<Value>>,
    pub(crate) moved: bool,
    pub(crate) renamed: bool,
    pub(crate) labels: bool,
}

impl Tracked {
    fn touched_properties(&self) -> bool {
        self.renamed || !self.properties.is_empty()
    }
}
fn changed_names(
    before: &serde_json::Map<String, Value>,
    after: &serde_json::Map<String, Value>,
) -> BTreeMap<String, Option<Value>> {
    before
        .keys()
        .chain(after.keys())
        .filter(|name| before.get(*name) != after.get(*name))
        .map(|name| (name.clone(), before.get(name).cloned()))
        .collect()
}
pub(crate) fn value_before(change: &EntryChange) -> Option<Value> {
    match change {
        EntryChange::Inserted(_) => None,
        EntryChange::Updated(old, _) | EntryChange::Removed(old) => match old {
            yrs::Out::Any(value) => any_to_json(value.clone()).ok(),
            _ => None,
        },
    }
}
fn entry_slot(slot: &planrs_automation::Slot, entry: &EntryBlock) -> planrs_automation::Slot {
    planrs_automation::Slot {
        name: slot.name.trim().to_owned(),
        document: None,
        block: Some(entry.id.clone()),
        path: Vec::new(),
        ..slot.clone()
    }
}
pub(crate) fn page_list_members(
    automation: &planrs_automation::Automation,
    view: &EntriesView,
    inside: &BTreeMap<String, Vec<EntryBlock>>,
    block_types: &std::collections::HashMap<String, String>,
) -> (planrs_automation::Members, planrs_automation::Members) {
    let mut now = planrs_automation::Members::new();
    let mut before = planrs_automation::Members::new();
    for (name, handle) in &automation.context {
        let planrs_automation::Handle::List {
            block,
            in_page: true,
            fields,
            ..
        } = handle
        else {
            continue;
        };
        let block = block.trim();
        let (expected_parent, expected_member) = match handle.source_kind() {
            Some("table") => ("table", "row"),
            Some("comments") => ("comments", "comment"),
            Some("recurring") => ("recurring", "recurring_task"),
            _ => ("checklist", "entry"),
        };
        let held = view
            .get(block)
            .filter(|_| block_types.get(block).map(String::as_str) == Some(expected_parent))
            .map_or(&[][..], Vec::as_slice);
        let was = inside.get(block).map_or(held, Vec::as_slice);
        let members = |entries: &[EntryBlock]| {
            entries
                .iter()
                .filter(|entry| entry.block_type == expected_member)
                .map(|entry| {
                    fields
                        .iter()
                        .map(|(field, slot)| (field.clone(), entry_slot(slot, entry)))
                        .collect()
                })
                .collect()
        };
        now.insert(name.clone(), members(held));
        before.insert(name.clone(), members(was));
    }
    (now, before)
}
fn poll_block_has_cross_page_deadline_ref(
    document: &CrdtDocument,
    poll_block: &str,
    changes: &LocalChanges,
) -> bool {
    let this_page = document
        .automation_page
        .as_deref()
        .or_else(|| document.declared_page())
        .unwrap_or("");
    let is_cross_page = |source: &planrs_automation::PollDeadlineSource| {
        matches!(
            source,
            planrs_automation::PollDeadlineSource::Ref { document_id, .. }
                if this_page.is_empty() || !document_id.eq_ignore_ascii_case(this_page)
        )
    };
    if is_cross_page(&document.poll_deadline_info(poll_block).0) {
        return true;
    }
    changes
        .blocks
        .get(poll_block)
        .and_then(Option::as_ref)
        .and_then(|record| record.get("poll"))
        .is_some_and(|cfg| is_cross_page(&planrs_automation::parse_poll_deadline_source(cfg).0))
}

fn automation_uses_cross_page_poll_deadline(
    document: &CrdtDocument,
    automation: &planrs_automation::Automation,
    changes: &LocalChanges,
) -> bool {
    automation.context.values().any(|handle| {
        handle.poll_block().is_some_and(|poll_block| {
            poll_block_has_cross_page_deadline_ref(document, poll_block, changes)
        })
    })
}

fn touched_by(
    document: &CrdtDocument,
    automation: &planrs_automation::Automation,
    changes: &LocalChanges,
    members: &planrs_automation::Members,
    before: &planrs_automation::Members,
    view: &EntriesView,
) -> bool {
    use planrs_automation::{Handle, Trigger};
    automation.when.iter().any(|trigger| match trigger {
        Trigger::Changed { handle } | Trigger::Added { handle } | Trigger::Removed { handle } => {
            let (name, field) = planrs_automation::split_path(handle);
            match automation.context.get(name) {
                Some(Handle::List { in_page: true, .. }) => {
                    let recurring_task_touched = |task_id: &str| {
                        changes.fields.contains_key(task_id)
                            || changes.inside.contains_key(task_id)
                            || view.get(task_id).is_some_and(|children| {
                                children.iter().any(|c| {
                                    c.block_type == "recurring_completion"
                                        && changes.fields.contains_key(&c.id)
                                })
                            })
                            || changes.inside.get(task_id).is_some_and(|children| {
                                children.iter().any(|c| {
                                    c.block_type == "recurring_completion"
                                        && changes.fields.contains_key(&c.id)
                                })
                            })
                    };
                    let is_recurring = automation
                        .context
                        .get(name)
                        .is_some_and(Handle::is_recurring_in_page);
                    members.get(name) != before.get(name)
                        || (is_recurring
                            && [members, before]
                                .iter()
                                .filter_map(|lists| lists.get(name))
                                .flatten()
                                .filter_map(|member| {
                                    member.values().find_map(|slot| slot.block.as_deref())
                                })
                                .any(recurring_task_touched))
                        || [members, before]
                            .iter()
                            .filter_map(|lists| lists.get(name))
                            .flatten()
                            .flat_map(|member| {
                                member
                                    .iter()
                                    .filter(|(key, _)| field.is_none_or(|field| field == *key))
                            })
                            .any(|(_, slot)| changes.touch(slot))
                }
                Some(Handle::List { .. }) | None => false,
                Some(h) if h.is_recurring_task_in_page() || h.is_recurring_task_field_in_page() => {
                    let Some(task_id) = h.recurring_task_block() else {
                        return false;
                    };
                    changes.fields.contains_key(task_id)
                        || changes.inside.contains_key(task_id)
                        || view.get(task_id).is_some_and(|children| {
                            children.iter().any(|c| {
                                c.block_type == "recurring_completion"
                                    && changes.fields.contains_key(&c.id)
                            })
                        })
                        || changes.inside.get(task_id).is_some_and(|children| {
                            children.iter().any(|c| {
                                c.block_type == "recurring_completion"
                                    && changes.fields.contains_key(&c.id)
                            })
                        })
                }
                Some(h) if h.is_poll_in_page() || h.is_poll_field_in_page() => {
                    let Some(poll_block) = h.poll_block() else {
                        return false;
                    };
                    let ref_prop_changed = !changes.properties.is_empty() && {
                        let this_page = document
                            .automation_page
                            .as_deref()
                            .or_else(|| document.declared_page())
                            .unwrap_or("");
                        !this_page.is_empty()
                            && matches!(
                                document.poll_deadline_info(poll_block).0,
                                planrs_automation::PollDeadlineSource::Ref {
                                    document_id,
                                    property,
                                } if document_id.eq_ignore_ascii_case(this_page)
                                    && property
                                        .split('.')
                                        .next()
                                        .is_some_and(|root| changes.properties.contains_key(root))
                            )
                    };
                    changes.blocks.contains_key(poll_block)
                        || ref_prop_changed
                        || changes.inside.contains_key(poll_block)
                        || view.get(poll_block).is_some_and(|children| {
                            children
                                .iter()
                                .filter(|c| c.block_type == "poll_option")
                                .any(|c| changes.fields.contains_key(&c.id))
                        })
                }
                Some(_) => automation
                    .slots_at(handle)
                    .is_some_and(|slots| slots.iter().any(|slot| changes.touch(slot))),
            }
        }
        Trigger::BlockTrigger {
            handle,
            trigger_kind,
            ..
        } => {
            let Some(event) = planrs_automation::BlockEventKind::from_trigger_kind(trigger_kind)
            else {
                return false;
            };
            let Some(found) = automation.context.get(handle.trim()) else {
                return false;
            };
            if event.is_comments_event() {
                members.get(handle.trim()) != before.get(handle.trim())
                    || members.get(handle.trim()).is_some_and(|list| {
                        list.iter().any(|member| {
                            member
                                .values()
                                .find_map(|slot| slot.block.as_deref())
                                .is_some_and(|id| changes.fields.contains_key(id))
                        })
                    })
            } else if let Some(poll_block) = found.poll_block() {
                if matches!(event, planrs_automation::BlockEventKind::Closed) {
                    changes.blocks.contains_key(poll_block)
                } else {
                    changes.inside.contains_key(poll_block)
                        || view.get(poll_block).is_some_and(|children| {
                            children
                                .iter()
                                .filter(|c| c.block_type == "poll_option")
                                .any(|c| changes.fields.contains_key(&c.id))
                        })
                }
            } else if event.is_recurring_event() {
                let task_touched = |task_id: &str| {
                    changes.fields.contains_key(task_id)
                        || changes.inside.contains_key(task_id)
                        || view.get(task_id).is_some_and(|children| {
                            children.iter().any(|c| {
                                c.block_type == "recurring_completion"
                                    && changes.fields.contains_key(&c.id)
                            })
                        })
                        || changes.inside.get(task_id).is_some_and(|children| {
                            children.iter().any(|c| {
                                c.block_type == "recurring_completion"
                                    && changes.fields.contains_key(&c.id)
                            })
                        })
                };
                if found.is_recurring_in_page() {
                    members.get(handle.trim()) != before.get(handle.trim())
                        || [members, before]
                            .iter()
                            .filter_map(|lists| lists.get(handle.trim()))
                            .flatten()
                            .filter_map(|member| {
                                member.values().find_map(|slot| slot.block.as_deref())
                            })
                            .any(task_touched)
                } else if let Some(task_id) = found.recurring_task_block() {
                    task_touched(task_id)
                } else {
                    false
                }
            } else {
                false
            }
        }
        Trigger::Schedule(_) | Trigger::Plugin { .. } => false,
    })
}
pub(crate) fn written_label(
    automation: &planrs_automation::Automation,
    members: &planrs_automation::Members,
    write: &planrs_automation::Write,
) -> String {
    use planrs_automation::Handle;
    let Some(block) = write.block.as_deref() else {
        return write.property.clone();
    };
    if write.append_entry || write.replace_checklist {
        for (name, handle) in &automation.context {
            if handle.checklist_block() == Some(block) {
                return handle
                    .label()
                    .filter(|label| !label.is_empty())
                    .unwrap_or(name)
                    .to_owned();
            }
        }
        return "Checklist".to_owned();
    }
    if write.replace_table {
        for (name, handle) in &automation.context {
            if handle.table_block() == Some(block) {
                return handle
                    .label()
                    .filter(|label| !label.is_empty())
                    .unwrap_or(name)
                    .to_owned();
            }
        }
        return "Table".to_owned();
    }
    if write.append_comment {
        for (name, handle) in &automation.context {
            if handle.comments_block() == Some(block) {
                return handle
                    .label()
                    .filter(|label| !label.is_empty())
                    .unwrap_or(name)
                    .to_owned();
            }
        }
        return "Comments".to_owned();
    }
    if write.append_recurring_task {
        for (name, handle) in &automation.context {
            if handle.recurring_block() == Some(block) {
                return handle
                    .label()
                    .filter(|label| !label.is_empty())
                    .unwrap_or(name)
                    .to_owned();
            }
        }
        return "Recurring tasks".to_owned();
    }
    if write.set_poll_closed {
        for (name, handle) in &automation.context {
            if handle.poll_block() == Some(block) {
                let label = handle
                    .label()
                    .filter(|label| !label.is_empty())
                    .unwrap_or(name);
                return if handle.is_poll_field_in_page() {
                    label.to_owned()
                } else {
                    format!("{label} › Closed")
                };
            }
        }
        return "Poll › Closed".to_owned();
    }
    let source = |handle: &Handle| {
        let (Handle::Property { source, .. }
        | Handle::Object { source, .. }
        | Handle::List { source, .. }) = handle;
        source.clone()
    };
    let field_label = |handle: &Handle, field: &str| {
        source(handle)
            .and_then(|source| {
                source
                    .get("fields")?
                    .get(field)?
                    .as_str()
                    .filter(|label| !label.is_empty())
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| {
                if field.starts_with("v_col_")
                    || matches!(handle.source_kind(), Some("table" | "row"))
                {
                    "Column".to_owned()
                } else {
                    field.to_owned()
                }
            })
    };
    let names = |slot: &planrs_automation::Slot| {
        slot.location().block.as_deref() == Some(block) && slot.name.trim() == write.property
    };
    for (name, list) in members {
        let Some(handle) = automation.context.get(name) else {
            continue;
        };
        for (index, member) in list.iter().enumerate() {
            if let Some((field, _)) = member.iter().find(|(_, slot)| names(slot)) {
                let label = handle
                    .label()
                    .filter(|label| !label.is_empty())
                    .unwrap_or(name);
                let item_word = match handle.source_kind() {
                    Some("table") => "Row",
                    Some("comments") => "Comment",
                    _ => "Entry",
                };
                return format!(
                    "{label} › {item_word} {} › {}",
                    index + 1,
                    field_label(handle, field)
                );
            }
        }
    }
    for (name, handle) in &automation.context {
        for (field, slot) in handle.slots() {
            if names(&slot) {
                let label = handle
                    .label()
                    .filter(|label| !label.is_empty())
                    .unwrap_or_else(|| {
                        if handle.source_kind() == Some("cell") {
                            "Column"
                        } else {
                            name
                        }
                    });
                return field.map_or_else(
                    || label.to_owned(),
                    |field| format!("{label} › {}", field_label(handle, field)),
                );
            }
        }
    }
    write.property.clone()
}
#[cfg(not(target_arch = "wasm32"))]
fn with_native_clock<R>(body: impl FnOnce(Option<planrs_automation::TraceClock<'_>>) -> R) -> R {
    let start = std::time::Instant::now();
    let clock = || u64::try_from(start.elapsed().as_micros()).unwrap_or(u64::MAX);
    body(Some(&clock))
}

#[cfg(target_arch = "wasm32")]
fn with_native_clock<R>(body: impl FnOnce(Option<planrs_automation::TraceClock<'_>>) -> R) -> R {
    body(None)
}
struct RunInputs {
    stored: BTreeMap<planrs_automation::Location, Value>,
    previous: BTreeMap<planrs_automation::Location, Option<Value>>,
    members: planrs_automation::Members,
    before: planrs_automation::Members,
}

impl CrdtDocument {
    pub(crate) fn absorb_local_changes(&mut self) {
        let tracked = std::mem::take(&mut *lock(&self.tracked));
        let touched = tracked.touched_properties();
        let properties = match self.property_view.take() {
            Some(before) if touched => {
                let (view, changed) = if let Ok(after) = self.get_properties() {
                    let changed = changed_names(&before, &after);
                    (after, changed)
                } else {
                    (before, BTreeMap::new())
                };
                self.property_view = Some(view);
                changed
            }
            Some(before) => {
                self.property_view = Some(before);
                BTreeMap::new()
            }
            None if self.page.is_some() => {
                if self.entries_view.is_some() {
                    self.property_view = self.get_properties().ok();
                }
                BTreeMap::new()
            }
            None => tracked.properties,
        };
        let mut later = LocalChanges {
            properties,
            fields: tracked.fields,
            blocks: tracked.blocks,
            ..LocalChanges::default()
        };
        if tracked.moved
            && let Some(before) = self.entries_view.take()
        {
            let after = self.read_entries_view();
            for block in before.keys().chain(after.keys()) {
                let was = before.get(block);
                if was != after.get(block) {
                    later
                        .inside
                        .entry(block.clone())
                        .or_insert_with(|| was.cloned().unwrap_or_default());
                }
            }
            self.entries_view = Some(after);
        }
        if tracked.labels
            && let Some(before) = self.label_view.take()
        {
            let after = root_labels(&self.doc.transact());
            for entry in before.keys().chain(after.keys()) {
                if before.get(entry) != after.get(entry) {
                    later
                        .labels
                        .entry(entry.clone())
                        .or_insert_with(|| before.get(entry).cloned());
                }
            }
            self.label_view = Some(after);
        }
        self.local_changes.merge(later);
    }
    pub(crate) fn forget_tracked(&mut self) {
        let tracked = std::mem::take(&mut *lock(&self.tracked));
        if tracked.moved && self.entries_view.is_some() {
            self.entries_view = Some(self.read_entries_view());
        }
        if tracked.labels && self.label_view.is_some() {
            self.label_view = Some(root_labels(&self.doc.transact()));
        }
        if tracked.touched_properties()
            && self.property_view.is_some()
            && let Ok(view) = self.get_properties()
        {
            self.property_view = Some(view);
        }
    }
    pub fn take_local_changes(&mut self) -> LocalChanges {
        self.absorb_local_changes();
        let mut changes = std::mem::take(&mut self.local_changes);
        self.prune_local_changes(&mut changes);
        changes
    }
    pub fn prune_local_changes(&self, changes: &mut LocalChanges) {
        if self.page.is_some()
            && !changes.properties.is_empty()
            && let Ok(view) = self.get_properties()
        {
            changes
                .properties
                .retain(|name, before| view.get(name) != before.as_ref());
        }
        let txn = self.doc.transact();
        let plain = |value: Option<yrs::Out>| match value {
            Some(yrs::Out::Any(value)) => any_to_json(value).ok(),
            _ => None,
        };
        if self.page.is_none() {
            changes
                .properties
                .retain(|name, before| plain(self.properties.get(&txn, name)) != *before);
        }
        changes.fields.retain(|block, fields| {
            fields.retain(|field, before| {
                plain(self.fields.get(&txn, &field_key(block, field))) != *before
            });
            !fields.is_empty()
        });
        if !changes.labels.is_empty() {
            let labels = root_labels(&txn);
            changes
                .labels
                .retain(|entry, before| labels.get(entry) != before.as_ref());
        }
        if let Some(view) = &self.entries_view {
            changes.inside.retain(|block, before| {
                view.get(block)
                    .map_or(!before.is_empty(), |now| now != before)
            });
        }
        changes
            .blocks
            .retain(|block, before| plain(self.page_blocks.get(&txn, block)) != *before);
    }
    pub(crate) fn read_entries_view(&self) -> EntriesView {
        let txn = self.doc.transact();
        let mut seen = std::collections::HashSet::new();
        let shown: Vec<String> = self
            .page_block_order
            .iter(&txn)
            .filter_map(|value| match value {
                yrs::Out::Any(Any::String(id)) => Some(id.to_string()),
                _ => None,
            })
            .filter(|id| self.page_blocks.get(&txn, id).is_some() && seen.insert(id.clone()))
            .collect();
        let parents = {
            let ids: std::collections::HashSet<&str> = shown.iter().map(String::as_str).collect();
            self.shown_block_parents(&txn, &ids)
        };
        let mut view = EntriesView::new();
        for id in shown {
            let Some(parent) = parents.get(&id) else {
                continue;
            };
            let Some(yrs::Out::Any(Any::Map(record))) = self.page_blocks.get(&txn, &id) else {
                continue;
            };
            if !matches!(record.get("id"), Some(Any::String(stored)) if **stored == *id) {
                continue;
            }
            let block_type = match record.get("type") {
                Some(Any::String(kind)) => kind.to_string(),
                _ => String::new(),
            };
            view.entry(parent.clone())
                .or_default()
                .push(EntryBlock { id, block_type });
        }
        view
    }
    #[must_use]
    pub fn automations(&self) -> Vec<(String, Value)> {
        let txn = self.doc.transact();
        let mut automations: Vec<(String, Value)> = self
            .automations
            .iter(&txn)
            .filter_map(|(id, value)| match value {
                yrs::Out::Any(value) => any_to_json(value).ok().map(|value| (id.to_owned(), value)),
                _ => None,
            })
            .collect();
        automations.sort_unstable_by(|left, right| left.0.cmp(&right.0));
        automations
    }
    pub fn set_automation(&mut self, id: &str, value: &Value) -> Result<(), CrdtError> {
        self.set_automation_with(id, value, &planrs_automation::plugins::catalog())
    }
    pub fn set_automation_with(
        &mut self,
        id: &str,
        value: &Value,
        catalog: &planrs_automation::plugins::PluginCatalog,
    ) -> Result<(), CrdtError> {
        if id.trim().is_empty() {
            return Err(CrdtError::EmptyName("automation id"));
        }
        if id.len() > MAX_AUTOMATION_KEY_BYTES {
            return Err(CrdtError::InvalidAutomation(format!(
                "an automation id holds at most {MAX_AUTOMATION_KEY_BYTES} bytes"
            )));
        }
        let automation = self
            .parse_automation(value)
            .map_err(CrdtError::InvalidAutomation)?;
        let labels = self.labels_for(&automation);
        planrs_automation::analyze_with(&automation, catalog).map_err(|problems| {
            CrdtError::InvalidAutomation(
                planrs_automation::labelled_problems(problems, &labels)
                    .iter()
                    .map(|problem| problem.message.as_str())
                    .collect::<Vec<_>>()
                    .join("; "),
            )
        })?;
        let conflicts = self.automation_conflicts(id, &automation);
        if !conflicts.is_empty() {
            return Err(CrdtError::InvalidAutomation(
                planrs_automation::labelled_problems(conflicts, &labels)
                    .iter()
                    .map(|problem| problem.message.as_str())
                    .collect::<Vec<_>>()
                    .join("; "),
            ));
        }
        let value = json_to_any(value)?;
        check_bounded_any(
            &value,
            &format!("automation '{id}'"),
            MAX_AUTOMATION_ENTRY_BYTES,
            true,
        )?;
        let mut txn = self.doc.transact_mut();
        if self.automations.get(&txn, id).is_none()
            && self.automations.len(&txn) as usize >= MAX_AUTOMATIONS
        {
            return Err(CrdtError::InvalidAutomation(format!(
                "a document holds at most {MAX_AUTOMATIONS} automations"
            )));
        }
        self.automations.try_update(&mut txn, id, value);
        Ok(())
    }
    pub fn automation_conflicts(
        &self,
        id: &str,
        automation: &planrs_automation::Automation,
    ) -> Vec<planrs_automation::Problem> {
        let others: Vec<(String, planrs_automation::Automation)> = self
            .automations()
            .into_iter()
            .filter_map(|(other, value)| {
                self.parse_automation(&value)
                    .ok()
                    .map(|parsed| (other, parsed))
            })
            .collect();
        planrs_automation::conflicts(id, automation, &others)
    }
    pub fn remove_automation(&mut self, id: &str) -> bool {
        let mut txn = self.doc.transact_mut();
        let removed = self.automations.remove(&mut txn, id).is_some();
        if removed {
            self.remove_automation_traces_in_txn(&mut txn, id);
        }
        removed
    }
    pub fn run_triggered_automations(&mut self, now: i64) -> Vec<AutomationRun> {
        let mut changes = self.take_local_changes();
        self.run_automations_for(&mut changes, now)
    }
    pub fn run_automations_for(
        &mut self,
        changes: &mut LocalChanges,
        now: i64,
    ) -> Vec<AutomationRun> {
        with_native_clock(|clock| self.run_automations_for_with_clock(changes, now, clock))
    }
    pub fn run_automations_for_with_clock(
        &mut self,
        changes: &mut LocalChanges,
        now: i64,
        clock: Option<planrs_automation::TraceClock<'_>>,
    ) -> Vec<AutomationRun> {
        if changes.is_empty() || self.automations.len(&self.doc.transact()) == 0 {
            return Vec::new();
        }
        self.absorb_local_changes();
        let mut view: Option<EntriesView> = None;
        let mut shown_types: Option<std::collections::HashMap<String, String>> = None;
        let mut runs = Vec::new();
        for (id, value) in self.automations().into_iter().take(MAX_AUTOMATIONS) {
            let Ok(automation) = self.parse_automation(&value) else {
                continue;
            };
            if !automation.enabled {
                continue;
            }
            let has_page_lists = automation
                .context
                .values()
                .any(planrs_automation::Handle::is_list_in_page);
            let (members, before) = if has_page_lists {
                let view = view.get_or_insert_with(|| self.read_entries_view());
                let types =
                    shown_types.get_or_insert_with(|| self.shown_block_types(&self.doc.transact()));
                page_list_members(&automation, view, &changes.inside, types)
            } else {
                Default::default()
            };
            if automation.uses_other_documents()
                || automation_uses_cross_page_poll_deadline(self, &automation, changes)
            {
                let view = view.get_or_insert_with(|| self.read_entries_view());
                if touched_by(self, &automation, changes, &members, &before, view) {
                    changes.automations.insert(id);
                }
                continue;
            }
            let Ok((stored, previous)) =
                self.automation_inputs(&automation, changes, [&members, &before], None, now)
            else {
                continue;
            };
            let fired = planrs_automation::contained(|| {
                planrs_automation::fired_in(&automation, &stored, &previous, &members, &before)
            });
            if let Ok(Some(fired)) = fired {
                let inputs = RunInputs {
                    stored,
                    previous,
                    members,
                    before,
                };
                runs.push(self.run_automation(
                    id,
                    &automation,
                    &fired,
                    &inputs,
                    now,
                    None,
                    planrs_automation::TraceOrigin::Client,
                    clock,
                ));
            }
        }
        runs
    }
    pub fn run_scheduled_automation(
        &mut self,
        id: &str,
        now: i64,
        answers: &planrs_automation::plugins::PluginAnswers,
    ) -> Result<AutomationRun, CrdtError> {
        let catalog = planrs_automation::plugins::catalog();
        self.run_scheduled_automation_with(
            id,
            now,
            planrs_automation::Answers {
                catalog: &catalog,
                answers,
            },
        )
    }
    pub fn run_scheduled_automation_with(
        &mut self,
        id: &str,
        now: i64,
        plugins: planrs_automation::Answers<'_>,
    ) -> Result<AutomationRun, CrdtError> {
        self.run_scheduled_automation_with_actor(id, None, now, plugins)
    }
    pub fn run_scheduled_automation_with_actor(
        &mut self,
        id: &str,
        actor_id: Option<&str>,
        now: i64,
        plugins: planrs_automation::Answers<'_>,
    ) -> Result<AutomationRun, CrdtError> {
        let value = self
            .automations()
            .into_iter()
            .take(MAX_AUTOMATIONS)
            .find_map(|(key, value)| (key == id).then_some(value))
            .ok_or_else(|| CrdtError::InvalidAutomation(format!("no automation '{id}'")))?;
        let automation = self
            .parse_automation(&value)
            .map_err(CrdtError::InvalidAutomation)?;
        if !automation.enabled {
            return Err(CrdtError::InvalidAutomation(format!(
                "automation '{id}' is disabled"
            )));
        }
        if !automation
            .when
            .iter()
            .any(|trigger| matches!(trigger, planrs_automation::Trigger::Schedule(_)))
        {
            return Err(CrdtError::InvalidAutomation(format!(
                "automation '{id}' has no schedule"
            )));
        }
        self.absorb_local_changes();
        let shown_types = self.shown_block_types(&self.doc.transact());
        let (members, _) = page_list_members(
            &automation,
            &self.read_entries_view(),
            &BTreeMap::new(),
            &shown_types,
        );
        let (stored, previous) = self.automation_inputs(
            &automation,
            &LocalChanges::default(),
            [&members, &members],
            None,
            now,
        )?;
        let inputs = RunInputs {
            stored,
            previous,
            before: members.clone(),
            members,
        };
        let prev_actor = self.automation_actor.take();
        self.automation_actor = actor_id.map(str::to_owned);
        let run = with_native_clock(|clock| {
            self.run_automation(
                id.to_owned(),
                &automation,
                &planrs_automation::Fired::Schedule,
                &inputs,
                now,
                Some(plugins),
                planrs_automation::TraceOrigin::Server,
                clock,
            )
        });
        self.automation_actor = prev_actor;
        Ok(run)
    }
    #[must_use]
    pub fn automation_trigger_subscriptions(
        &self,
        automation: &planrs_automation::Automation,
        catalog: &planrs_automation::plugins::PluginCatalog,
    ) -> Vec<planrs_automation::AutomationTriggerSubscription> {
        let shown_types = self.shown_block_types(&self.doc.transact());
        let (members, _) = page_list_members(
            automation,
            &self.read_entries_view(),
            &BTreeMap::new(),
            &shown_types,
        );
        let Ok((stored, _)) = self.automation_inputs(
            automation,
            &LocalChanges::default(),
            [&members, &members],
            None,
            0,
        ) else {
            return Vec::new();
        };
        planrs_automation::automation_trigger_subscriptions(automation, &stored, &members, catalog)
    }
    #[must_use]
    pub fn plugin_trigger_subscriptions(
        &self,
        automation: &planrs_automation::Automation,
        catalog: &planrs_automation::plugins::PluginCatalog,
    ) -> Vec<planrs_automation::plugins::PluginTriggerSubscriptionKey> {
        self.automation_trigger_subscriptions(automation, catalog)
            .into_iter()
            .filter(|sub| sub.target_owner_kind == planrs_automation::TriggerOwnerKind::Plugin)
            .map(
                |sub| planrs_automation::plugins::PluginTriggerSubscriptionKey {
                    installation_id: sub.target_owner_id,
                    trigger: sub.trigger_kind,
                    inputs_json: sub.inputs_json,
                },
            )
            .collect()
    }
    #[must_use]
    pub fn has_parameterized_plugin_triggers(&self) -> bool {
        self.automations()
            .into_iter()
            .take(MAX_AUTOMATIONS)
            .any(|(_, def)| {
                self.parse_automation(&def).is_ok_and(|auto| {
                    auto.enabled
                        && auto.when.iter().any(|t| {
                            matches!(
                                t,
                                planrs_automation::Trigger::Plugin { args, .. }
                                    if !args.is_empty()
                            )
                        })
                })
            })
    }
    #[must_use]
    pub fn has_block_dependent_plugin_trigger(&self) -> bool {
        match self
            .block_dependent_plugin_trigger_cache
            .load(Ordering::Relaxed)
        {
            BLOCK_PLUGIN_TRIGGER_FALSE => return false,
            BLOCK_PLUGIN_TRIGGER_TRUE => return true,
            _ => {}
        }
        let result = self.compute_has_block_dependent_plugin_trigger();
        self.block_dependent_plugin_trigger_cache.store(
            if result {
                BLOCK_PLUGIN_TRIGGER_TRUE
            } else {
                BLOCK_PLUGIN_TRIGGER_FALSE
            },
            Ordering::Relaxed,
        );
        result
    }
    fn compute_has_block_dependent_plugin_trigger(&self) -> bool {
        if self.automations.len(&self.doc.transact()) == 0 {
            return false;
        }
        self.automations()
            .into_iter()
            .take(MAX_AUTOMATIONS)
            .any(|(_, def)| {
                self.parse_automation(&def).is_ok_and(|auto| {
                    auto.enabled
                        && auto.when.iter().any(|t| {
                            matches!(
                                t,
                                planrs_automation::Trigger::Plugin { args, .. }
                                    if args.iter().any(|arg| {
                                        plugin_trigger_arg_is_block_dependent(arg, &auto.context)
                                    })
                            )
                        })
                })
            })
    }
    #[must_use]
    pub fn poll_deadline_info(
        &self,
        block_id: &str,
    ) -> (planrs_automation::PollDeadlineSource, bool) {
        let txn = self.doc.transact();
        if self.shown_block_type(&txn, block_id).as_deref() != Some("poll") {
            return (planrs_automation::PollDeadlineSource::None, false);
        }
        let Some(yrs::Out::Any(record)) = self.page_blocks.get(&txn, block_id) else {
            return (planrs_automation::PollDeadlineSource::None, false);
        };
        let Ok(Value::Object(map)) = any_to_json(record) else {
            return (planrs_automation::PollDeadlineSource::None, false);
        };
        let Some(poll_cfg) = map.get("poll") else {
            return (planrs_automation::PollDeadlineSource::None, false);
        };
        planrs_automation::parse_poll_deadline_source(poll_cfg)
    }
    #[allow(clippy::too_many_arguments)]
    pub fn run_trigger_automation_with(
        &mut self,
        id: &str,
        invocation: TriggerInvocation<'_>,
        actor_id: Option<&str>,
        now: i64,
        plugins: planrs_automation::Answers<'_>,
    ) -> Result<AutomationRun, CrdtError> {
        let value = self
            .automations()
            .into_iter()
            .take(MAX_AUTOMATIONS)
            .find_map(|(key, value)| (key == id).then_some(value))
            .ok_or_else(|| CrdtError::InvalidAutomation(format!("no automation '{id}'")))?;
        let automation = self
            .parse_automation(&value)
            .map_err(CrdtError::InvalidAutomation)?;
        if !automation.enabled {
            return Err(CrdtError::InvalidAutomation(format!(
                "automation '{id}' is disabled"
            )));
        }
        match invocation {
            TriggerInvocation::BlockScheduled {
                owner_kind,
                owner_id,
                trigger_kind,
                slot_key,
                expected_occurrence_key,
                writers,
                external_properties,
            } => {
                let key = planrs_automation::TriggerKey {
                    owner_kind,
                    owner_id: owner_id.to_owned(),
                    trigger_kind: trigger_kind.to_owned(),
                    slot_key: slot_key.to_owned(),
                };
                let doc_id = self
                    .declared_page()
                    .or(self.automation_page.as_deref())
                    .map(str::to_owned);
                let Some(fired_payload) = self.evaluate_due_trigger(
                    &key,
                    &planrs_automation::TriggerFireContext {
                        now_ms: now,
                        document_id: doc_id.as_deref(),
                        writers,
                        external_properties,
                        expected_occurrence_key,
                    },
                ) else {
                    return Ok(AutomationRun {
                        automation: id.to_owned(),
                        name: automation.name,
                        result: AutomationResult::Skipped {
                            condition: 0,
                            made: Vec::new(),
                        },
                    });
                };
                let listens = automation.when.iter().any(|t| {
                    matches!(
                        t,
                        planrs_automation::Trigger::BlockTrigger {
                            block,
                            trigger_kind: tk,
                            slot_key: sk,
                            ..
                        } if tk == trigger_kind
                            && (sk.is_empty() || sk == slot_key)
                            && (block == &fired_payload.owner_id
                                || fired_payload
                                    .parent_block_id
                                    .as_deref()
                                    .is_some_and(|parent| parent == block))
                    )
                });
                if !listens {
                    return Err(CrdtError::InvalidAutomation(format!(
                        "automation '{id}' does not listen to trigger '{trigger_kind}' on '{owner_id}'"
                    )));
                }
                self.absorb_local_changes();
                let prev_writers = self.document_writers.take();
                self.document_writers = writers.map(<[String]>::to_vec);
                let shown_types = self.shown_block_types(&self.doc.transact());
                let (members, _) = page_list_members(
                    &automation,
                    &self.read_entries_view(),
                    &BTreeMap::new(),
                    &shown_types,
                );
                let mut overrides = BTreeMap::new();
                if fired_payload.trigger_kind
                    == planrs_automation::triggers::providers::poll::POLL_DEADLINE_KIND
                    && let Some(deadline_iso) = fired_payload
                        .payload
                        .get("deadline")
                        .and_then(Value::as_str)
                    && !deadline_iso.is_empty()
                {
                    overrides.insert(fired_payload.owner_id.clone(), deadline_iso.to_owned());
                }
                let inputs_res = self.automation_inputs(
                    &automation,
                    &LocalChanges::default(),
                    [&members, &members],
                    (!overrides.is_empty()).then_some(&overrides),
                    now,
                );
                self.document_writers = prev_writers;
                let (stored, previous) = inputs_res?;
                let inputs = RunInputs {
                    stored,
                    previous,
                    before: members.clone(),
                    members,
                };
                let prev_actor = self.automation_actor.take();
                self.automation_actor = actor_id.map(str::to_owned);
                let run = with_native_clock(|clock| {
                    self.run_automation(
                        id.to_owned(),
                        &automation,
                        &planrs_automation::Fired::BlockTrigger {
                            handle: None,
                            fired: Box::new(fired_payload),
                        },
                        &inputs,
                        now,
                        Some(plugins),
                        planrs_automation::TraceOrigin::Server,
                        clock,
                    )
                });
                self.automation_actor = prev_actor;
                Ok(run)
            }
            TriggerInvocation::Plugin {
                installation_id,
                trigger,
                inputs_json,
                payload,
            } => {
                let listens = automation.when.iter().any(|t| {
                    matches!(
                        t,
                        planrs_automation::Trigger::Plugin {
                            installation_id: inst,
                            trigger: tr,
                            ..
                        } if inst == installation_id && tr == trigger
                    )
                });
                if !listens {
                    let plugin_label = plugins
                        .catalog
                        .plugin(installation_id)
                        .map_or("a missing plugin", |plugin| plugin.name.as_str());
                    return Err(CrdtError::InvalidAutomation(format!(
                        "automation '{id}' does not listen to plugin trigger '{plugin_label}.{trigger}'"
                    )));
                }
                self.absorb_local_changes();
                let shown_types = self.shown_block_types(&self.doc.transact());
                let (members, _) = page_list_members(
                    &automation,
                    &self.read_entries_view(),
                    &BTreeMap::new(),
                    &shown_types,
                );
                let (stored, previous) = self.automation_inputs(
                    &automation,
                    &LocalChanges::default(),
                    [&members, &members],
                    None,
                    now,
                )?;
                let inputs = RunInputs {
                    stored,
                    previous,
                    before: members.clone(),
                    members,
                };
                let prev_actor = self.automation_actor.take();
                self.automation_actor = actor_id.map(str::to_owned);
                let run = with_native_clock(|clock| {
                    self.run_automation(
                        id.to_owned(),
                        &automation,
                        &planrs_automation::Fired::Plugin {
                            installation_id: installation_id.to_owned(),
                            trigger: trigger.to_owned(),
                            inputs_json: inputs_json.to_owned(),
                            payload: payload.clone(),
                        },
                        &inputs,
                        now,
                        Some(plugins),
                        planrs_automation::TraceOrigin::Server,
                        clock,
                    )
                });
                self.automation_actor = prev_actor;
                Ok(run)
            }
        }
    }
    #[allow(clippy::too_many_arguments)]
    pub fn run_plugin_triggered_automation_with(
        &mut self,
        id: &str,
        installation_id: &str,
        trigger: &str,
        inputs_json: &str,
        payload: &Value,
        now: i64,
        plugins: planrs_automation::Answers<'_>,
    ) -> Result<AutomationRun, CrdtError> {
        self.run_trigger_automation_with(
            id,
            TriggerInvocation::Plugin {
                installation_id,
                trigger,
                inputs_json,
                payload,
            },
            None,
            now,
            plugins,
        )
    }
    #[expect(
        clippy::type_complexity,
        clippy::too_many_lines,
        reason = "the two maps a run takes, including synthesized comment and poll snapshots, built in one place"
    )]
    fn automation_inputs(
        &self,
        automation: &planrs_automation::Automation,
        changes: &LocalChanges,
        lists: [&planrs_automation::Members; 2],
        poll_deadline_overrides: Option<&BTreeMap<String, String>>,
        now: i64,
    ) -> Result<
        (
            BTreeMap<planrs_automation::Location, Value>,
            BTreeMap<planrs_automation::Location, Option<Value>>,
        ),
        CrdtError,
    > {
        use planrs_automation::Location;
        let props_map = self.get_properties()?;
        let mut stored: BTreeMap<Location, Value> = props_map
            .iter()
            .map(|(property, value)| (Location::property(None, property.clone()), value.clone()))
            .collect();
        let mut comment_blocks: BTreeSet<String> = BTreeSet::new();
        let mut recurring_task_blocks: BTreeSet<String> = BTreeSet::new();
        for (name, handle) in &automation.context {
            if handle.is_comments_in_page() {
                for list in lists {
                    if let Some(members) = list.get(name) {
                        for member in members {
                            if let Some(block_id) =
                                member.values().find_map(|slot| slot.block.as_ref())
                            {
                                comment_blocks.insert(block_id.clone());
                            }
                        }
                    }
                }
            } else if handle.is_recurring_in_page() {
                for list in lists {
                    if let Some(members) = list.get(name) {
                        for member in members {
                            if let Some(block_id) =
                                member.values().find_map(|slot| slot.block.as_ref())
                            {
                                recurring_task_blocks.insert(block_id.clone());
                            }
                        }
                    }
                }
            } else if let Some(task_id) = handle.recurring_task_block() {
                recurring_task_blocks.insert(task_id.to_owned());
            }
        }
        let mut poll_blocks: BTreeSet<String> = automation
            .context
            .values()
            .filter_map(|handle| handle.poll_block().map(str::to_owned))
            .collect();
        for trigger in &automation.when {
            if let planrs_automation::Trigger::BlockTrigger {
                block,
                trigger_kind,
                ..
            } = trigger
                && trigger_kind == planrs_automation::triggers::providers::poll::POLL_DEADLINE_KIND
                && !block.trim().is_empty()
            {
                poll_blocks.insert(block.trim().to_owned());
            }
        }
        let blocks: BTreeSet<String> = automation
            .context
            .values()
            .flat_map(|handle| handle.slots().into_iter().map(|(_, slot)| slot))
            .chain(
                lists
                    .into_iter()
                    .flat_map(BTreeMap::values)
                    .flatten()
                    .flat_map(|member| member.values().cloned()),
            )
            .filter_map(|slot| slot.location().block)
            .filter(|id| {
                !comment_blocks.contains(id)
                    && !poll_blocks.contains(id)
                    && !recurring_task_blocks.contains(id)
            })
            .collect();
        let shown_types = if blocks.is_empty()
            && comment_blocks.is_empty()
            && poll_blocks.is_empty()
            && recurring_task_blocks.is_empty()
            && changes.fields.is_empty()
        {
            std::collections::HashMap::new()
        } else {
            self.shown_block_types(&self.doc.transact())
        };
        let mut block_types = shown_types.clone();
        for entry in changes.inside.values().flatten() {
            block_types
                .entry(entry.id.clone())
                .or_insert_with(|| entry.block_type.clone());
        }
        if !blocks.is_empty() {
            let txn = self.doc.transact();
            for (key, value) in self.fields.iter(&txn) {
                let (Some((block, field)), yrs::Out::Any(value)) = (split_field_key(key), value)
                else {
                    continue;
                };
                let block_type = block_types.get(block).map(String::as_str);
                if blocks.contains(block)
                    && (block_type == Some("row") || field != LABEL_FIELD)
                    && let Some(value) = any_to_json(value)
                        .ok()
                        .and_then(|value| automation_field_value(block_type, field, value))
                {
                    stored.insert(Location::field(block.to_owned(), field.to_owned()), value);
                }
            }
            let mut labels = root_labels(&txn);
            for block in &blocks {
                if shown_types.get(block).map(String::as_str) == Some("entry") {
                    stored.insert(
                        Location::field(block.clone(), LABEL_FIELD.to_owned()),
                        Value::String(labels.remove(block).unwrap_or_default()),
                    );
                }
            }
        }
        let mut previous: BTreeMap<Location, Option<Value>> = changes
            .properties
            .iter()
            .map(|(property, before)| (Location::property(None, property.clone()), before.clone()))
            .collect();
        for (block, before) in &changes.labels {
            if block_types.get(block).map(String::as_str) == Some("row") {
                continue;
            }
            previous.insert(
                Location::field(block.clone(), LABEL_FIELD.to_owned()),
                before.clone().map(Value::String),
            );
        }
        for (block, fields) in &changes.fields {
            if comment_blocks.contains(block)
                || poll_blocks.contains(block)
                || recurring_task_blocks.contains(block)
            {
                continue;
            }
            let block_type = block_types.get(block).map(String::as_str);
            if matches!(
                block_type,
                Some("comment" | "poll_option" | "recurring_task" | "recurring_completion")
            ) {
                continue;
            }
            for (field, before) in fields {
                if block_type != Some("row") && field == LABEL_FIELD {
                    continue;
                }
                previous.insert(
                    Location::field(block.clone(), field.clone()),
                    before
                        .clone()
                        .and_then(|value| automation_field_value(block_type, field, value)),
                );
            }
        }
        keep_changed_labels(&stored, &mut previous, &block_types);
        if !comment_blocks.is_empty() {
            let txn = self.doc.transact();
            let mut raw_by_comment: BTreeMap<String, BTreeMap<String, Value>> = BTreeMap::new();
            for (key, value) in self.fields.iter(&txn) {
                let (Some((block, field)), yrs::Out::Any(val)) = (split_field_key(key), value)
                else {
                    continue;
                };
                if comment_blocks.contains(block)
                    && let Ok(json_val) = any_to_json(val)
                {
                    raw_by_comment
                        .entry(block.to_owned())
                        .or_default()
                        .insert(field.to_owned(), json_val);
                }
            }
            for comment_id in &comment_blocks {
                let raw = raw_by_comment.get(comment_id);
                let get_str = |k: &str| {
                    raw.and_then(|m| m.get(k))
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                };
                stored.insert(
                    Location::field(comment_id.clone(), "_comment_id".to_owned()),
                    Value::String(comment_id.clone()),
                );
                if let Some(author) = get_str("author") {
                    stored.insert(
                        Location::field(comment_id.clone(), "author".to_owned()),
                        Value::String(author),
                    );
                }
                let body_plain = get_str("body")
                    .map_or_default(|b| planrs_automation::comment_body_plain_text(&b));
                stored.insert(
                    Location::field(comment_id.clone(), "body".to_owned()),
                    Value::String(body_plain),
                );
                if let Some(created_at) = get_str("createdAt") {
                    stored.insert(
                        Location::field(comment_id.clone(), "created_at".to_owned()),
                        Value::String(created_at),
                    );
                }
                if let Some(edited_at) = get_str("editedAt") {
                    stored.insert(
                        Location::field(comment_id.clone(), "edited_at".to_owned()),
                        Value::String(edited_at),
                    );
                }
                let resolved = raw
                    .and_then(|m| m.get("resolved"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                stored.insert(
                    Location::field(comment_id.clone(), "resolved".to_owned()),
                    Value::Bool(resolved),
                );
                if let Some(reply_to) = get_str("replyTo") {
                    stored.insert(
                        Location::field(comment_id.clone(), "reply_to".to_owned()),
                        Value::String(reply_to),
                    );
                }
                let mut likes: BTreeSet<String> = BTreeSet::new();
                let mut dislikes: BTreeSet<String> = BTreeSet::new();
                let mut reactions: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
                if let Some(map) = raw {
                    for (k, v) in map {
                        if v != &Value::Bool(true) {
                            continue;
                        }
                        if let Some(uid) = k.strip_prefix("like:")
                            && !uid.is_empty()
                        {
                            likes.insert(uid.to_owned());
                        } else if let Some(uid) = k.strip_prefix("dislike:")
                            && !uid.is_empty()
                        {
                            dislikes.insert(uid.to_owned());
                        } else if let Some(rest) = k.strip_prefix("react:")
                            && let Some((emoji, uid)) = rest.rsplit_once(':')
                            && !emoji.is_empty()
                            && !uid.is_empty()
                        {
                            reactions
                                .entry(emoji.to_owned())
                                .or_default()
                                .insert(uid.to_owned());
                        }
                    }
                }
                let encode_reactions = |r: &BTreeMap<String, BTreeSet<String>>| -> (Value, usize) {
                    let mut total = 0usize;
                    let mut map = serde_json::Map::new();
                    for (emoji, users) in r {
                        if users.is_empty() {
                            continue;
                        }
                        total += users.len();
                        map.insert(
                            emoji.clone(),
                            Value::Array(users.iter().cloned().map(Value::String).collect()),
                        );
                    }
                    (Value::Object(map), total)
                };
                let likes_val = Value::Array(likes.iter().cloned().map(Value::String).collect());
                let dislikes_val =
                    Value::Array(dislikes.iter().cloned().map(Value::String).collect());
                let (reactions_val, react_count) = encode_reactions(&reactions);
                stored.insert(
                    Location::field(comment_id.clone(), "likes".to_owned()),
                    likes_val,
                );
                stored.insert(
                    Location::field(comment_id.clone(), "dislikes".to_owned()),
                    dislikes_val,
                );
                stored.insert(
                    Location::field(comment_id.clone(), "like_count".to_owned()),
                    Value::from(likes.len()),
                );
                stored.insert(
                    Location::field(comment_id.clone(), "dislike_count".to_owned()),
                    Value::from(dislikes.len()),
                );
                stored.insert(
                    Location::field(comment_id.clone(), "reactions".to_owned()),
                    reactions_val,
                );
                stored.insert(
                    Location::field(comment_id.clone(), "reaction_count".to_owned()),
                    Value::from(react_count),
                );
                if let Some(changed) = changes.fields.get(comment_id) {
                    let mut before_likes = likes.clone();
                    let mut before_dislikes = dislikes.clone();
                    let mut before_reactions = reactions.clone();
                    for (k, before_val) in changed {
                        let was_true = matches!(before_val, Some(Value::Bool(true)));
                        if let Some(uid) = k.strip_prefix("like:")
                            && !uid.is_empty()
                        {
                            if was_true {
                                before_likes.insert(uid.to_owned());
                            } else {
                                before_likes.remove(uid);
                            }
                        } else if let Some(uid) = k.strip_prefix("dislike:")
                            && !uid.is_empty()
                        {
                            if was_true {
                                before_dislikes.insert(uid.to_owned());
                            } else {
                                before_dislikes.remove(uid);
                            }
                        } else if let Some(rest) = k.strip_prefix("react:")
                            && let Some((emoji, uid)) = rest.rsplit_once(':')
                            && !emoji.is_empty()
                            && !uid.is_empty()
                        {
                            if was_true {
                                before_reactions
                                    .entry(emoji.to_owned())
                                    .or_default()
                                    .insert(uid.to_owned());
                            } else if let Some(set) = before_reactions.get_mut(emoji) {
                                set.remove(uid);
                                if set.is_empty() {
                                    before_reactions.remove(emoji);
                                }
                            }
                        } else {
                            let dsl_field = match k.as_str() {
                                "body" => Some((
                                    "body",
                                    before_val.as_ref().and_then(Value::as_str).map(|s| {
                                        Value::String(planrs_automation::comment_body_plain_text(s))
                                    }),
                                )),
                                "resolved" => Some((
                                    "resolved",
                                    Some(Value::Bool(
                                        before_val
                                            .as_ref()
                                            .and_then(Value::as_bool)
                                            .unwrap_or(false),
                                    )),
                                )),
                                "createdAt" => Some(("created_at", before_val.clone())),
                                "editedAt" => Some(("edited_at", before_val.clone())),
                                "replyTo" => Some(("reply_to", before_val.clone())),
                                "author" => Some(("author", before_val.clone())),
                                _ => None,
                            };
                            if let Some((name, val)) = dsl_field {
                                previous.insert(
                                    Location::field(comment_id.clone(), name.to_owned()),
                                    val,
                                );
                            }
                        }
                    }
                    if before_likes != likes {
                        previous.insert(
                            Location::field(comment_id.clone(), "likes".to_owned()),
                            Some(Value::Array(
                                before_likes.iter().cloned().map(Value::String).collect(),
                            )),
                        );
                        previous.insert(
                            Location::field(comment_id.clone(), "like_count".to_owned()),
                            Some(Value::from(before_likes.len())),
                        );
                    }
                    if before_dislikes != dislikes {
                        previous.insert(
                            Location::field(comment_id.clone(), "dislikes".to_owned()),
                            Some(Value::Array(
                                before_dislikes.iter().cloned().map(Value::String).collect(),
                            )),
                        );
                        previous.insert(
                            Location::field(comment_id.clone(), "dislike_count".to_owned()),
                            Some(Value::from(before_dislikes.len())),
                        );
                    }
                    if before_reactions != reactions {
                        let (before_r_val, before_r_count) = encode_reactions(&before_reactions);
                        previous.insert(
                            Location::field(comment_id.clone(), "reactions".to_owned()),
                            Some(before_r_val),
                        );
                        previous.insert(
                            Location::field(comment_id.clone(), "reaction_count".to_owned()),
                            Some(Value::from(before_r_count)),
                        );
                    }
                }
            }
        }
        if !poll_blocks.is_empty() {
            let txn = self.doc.transact();
            let entries_view = self.read_entries_view();
            let this_page = self
                .automation_page
                .as_deref()
                .or_else(|| self.declared_page())
                .unwrap_or("");
            let mut option_ids: BTreeSet<String> = BTreeSet::new();
            for poll_id in &poll_blocks {
                if let Some(children) = entries_view.get(poll_id) {
                    for child in children {
                        if child.block_type == "poll_option" {
                            option_ids.insert(child.id.clone());
                        }
                    }
                }
                if let Some(was_children) = changes.inside.get(poll_id) {
                    for child in was_children {
                        if child.block_type == "poll_option" {
                            option_ids.insert(child.id.clone());
                        }
                    }
                }
            }
            let mut raw_by_option: BTreeMap<String, BTreeMap<String, Value>> = BTreeMap::new();
            if !option_ids.is_empty() {
                for (key, value) in self.fields.iter(&txn) {
                    let (Some((block, field)), yrs::Out::Any(val)) = (split_field_key(key), value)
                    else {
                        continue;
                    };
                    if option_ids.contains(block)
                        && let Ok(json_val) = any_to_json(val)
                    {
                        raw_by_option
                            .entry(block.to_owned())
                            .or_default()
                            .insert(field.to_owned(), json_val);
                    }
                }
            }
            let before_props: Option<serde_json::Map<String, Value>> =
                (!changes.properties.is_empty()).then(|| {
                    let mut map = props_map.clone();
                    for (key, old_val) in &changes.properties {
                        match old_val {
                            Some(val) => {
                                map.insert(key.clone(), val.clone());
                            }
                            None => {
                                map.remove(key);
                            }
                        }
                    }
                    map
                });
            let extract_poll_cfg =
                |record: Option<&Value>,
                 props: &serde_json::Map<String, Value>,
                 override_deadline: Option<&str>| {
                    let poll_cfg = record.and_then(|r| r.get("poll"));
                    let question = poll_cfg
                        .and_then(|p| p.get("question"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    let multiple = poll_cfg
                        .and_then(|p| p.get("multiple"))
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let closed = poll_cfg
                        .and_then(|p| p.get("closed"))
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let deadline = if let Some(over) = override_deadline {
                        (!over.is_empty()).then(|| over.to_owned())
                    } else if let Some(cfg) = poll_cfg {
                        match planrs_automation::parse_poll_deadline_source(cfg).0 {
                            planrs_automation::PollDeadlineSource::Static(ms) => {
                                planrs_automation::format_poll_deadline_utc(ms)
                            }
                            planrs_automation::PollDeadlineSource::Ref {
                                document_id,
                                property,
                            } if !this_page.is_empty()
                                && document_id.eq_ignore_ascii_case(this_page) =>
                            {
                                planrs_automation::resolve_poll_deadline_from_properties(
                                    props, &property,
                                )
                                .and_then(planrs_automation::format_poll_deadline_utc)
                            }
                            _ => None,
                        }
                    } else {
                        None
                    };
                    (question, multiple, closed, deadline)
                };
            let build_options_snapshot =
                |opt_list: &[&str], reverse_changes: bool| -> (Value, i64, Vec<String>) {
                    let mut opts = Vec::with_capacity(opt_list.len());
                    let mut total_votes: i64 = 0;
                    let mut unique_voters: BTreeSet<String> = BTreeSet::new();
                    for &opt_id in opt_list {
                        let raw = raw_by_option.get(opt_id);
                        let mut label = raw
                            .and_then(|m| m.get("label"))
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned();
                        let mut votes: BTreeSet<String> = BTreeSet::new();
                        if let Some(map) = raw {
                            for (k, v) in map {
                                if v == &Value::Bool(true)
                                    && let Some(uid) = k.strip_prefix("vote:")
                                    && !uid.is_empty()
                                {
                                    votes.insert(uid.to_owned());
                                }
                            }
                        }
                        if reverse_changes && let Some(changed) = changes.fields.get(opt_id) {
                            for (k, before_val) in changed {
                                if k == "label" {
                                    before_val
                                        .as_ref()
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .clone_into(&mut label);
                                } else if let Some(uid) = k.strip_prefix("vote:")
                                    && !uid.is_empty()
                                {
                                    if matches!(before_val, Some(Value::Bool(true))) {
                                        votes.insert(uid.to_owned());
                                    } else {
                                        votes.remove(uid);
                                    }
                                }
                            }
                        }
                        let vote_count = i64::try_from(votes.len()).unwrap_or(i64::MAX);
                        total_votes = total_votes.saturating_add(vote_count);
                        unique_voters.extend(votes.iter().cloned());
                        opts.push(serde_json::json!({
                            "id": opt_id,
                            "label": label,
                            "votes": votes.into_iter().collect::<Vec<_>>(),
                            "vote_count": vote_count,
                        }));
                    }
                    (
                        Value::Array(opts),
                        total_votes,
                        unique_voters.into_iter().collect(),
                    )
                };
            for poll_id in &poll_blocks {
                let now_record = self
                    .page_blocks
                    .get(&txn, poll_id)
                    .and_then(|out| match out {
                        yrs::Out::Any(val) => any_to_json(val).ok(),
                        _ => None,
                    });
                let override_dl = poll_deadline_overrides
                    .and_then(|m| m.get(poll_id))
                    .map(String::as_str);
                let (question, multiple, closed, deadline) =
                    extract_poll_cfg(now_record.as_ref(), &props_map, override_dl);
                let now_opt_ids: Vec<&str> = entries_view.get(poll_id).map_or_default(|children| {
                    children
                        .iter()
                        .filter(|c| c.block_type == "poll_option")
                        .map(|c| c.id.as_str())
                        .collect()
                });
                let (now_options, now_total_votes, now_voters) =
                    build_options_snapshot(&now_opt_ids, false);
                let now_voter_count = i64::try_from(now_voters.len()).unwrap_or(i64::MAX);
                let now_voters_val =
                    Value::Array(now_voters.iter().cloned().map(Value::String).collect());
                stored.insert(
                    Location::field(poll_id.clone(), "question".to_owned()),
                    Value::String(question.clone()),
                );
                stored.insert(
                    Location::field(poll_id.clone(), "multiple".to_owned()),
                    Value::Bool(multiple),
                );
                if let Some(ref dl) = deadline {
                    stored.insert(
                        Location::field(poll_id.clone(), "deadline".to_owned()),
                        Value::String(dl.clone()),
                    );
                }
                stored.insert(
                    Location::field(poll_id.clone(), "closed".to_owned()),
                    Value::Bool(closed),
                );
                stored.insert(
                    Location::field(poll_id.clone(), "total_votes".to_owned()),
                    Value::from(now_total_votes),
                );
                stored.insert(
                    Location::field(poll_id.clone(), "voter_count".to_owned()),
                    Value::from(now_voter_count),
                );
                stored.insert(
                    Location::field(poll_id.clone(), "voters".to_owned()),
                    now_voters_val.clone(),
                );
                stored.insert(
                    Location::field(poll_id.clone(), "options".to_owned()),
                    now_options.clone(),
                );
                let prev_props = before_props.as_ref().unwrap_or(&props_map);
                if let Some(Some(before_record)) = changes.blocks.get(poll_id) {
                    let (old_q, old_m, old_c, old_d) =
                        extract_poll_cfg(Some(before_record), prev_props, None);
                    if old_q != question {
                        previous.insert(
                            Location::field(poll_id.clone(), "question".to_owned()),
                            Some(Value::String(old_q)),
                        );
                    }
                    if old_m != multiple {
                        previous.insert(
                            Location::field(poll_id.clone(), "multiple".to_owned()),
                            Some(Value::Bool(old_m)),
                        );
                    }
                    if old_c != closed {
                        previous.insert(
                            Location::field(poll_id.clone(), "closed".to_owned()),
                            Some(Value::Bool(old_c)),
                        );
                    }
                    if old_d != deadline {
                        previous.insert(
                            Location::field(poll_id.clone(), "deadline".to_owned()),
                            old_d.map(Value::String),
                        );
                    }
                } else if let Some(ref prev_props) = before_props {
                    let (_, _, _, old_d) = extract_poll_cfg(now_record.as_ref(), prev_props, None);
                    if old_d != deadline {
                        previous.insert(
                            Location::field(poll_id.clone(), "deadline".to_owned()),
                            old_d.map(Value::String),
                        );
                    }
                }
                let options_touched = changes.inside.contains_key(poll_id)
                    || now_opt_ids
                        .iter()
                        .any(|opt_id| changes.fields.contains_key(*opt_id))
                    || changes.inside.get(poll_id).is_some_and(|was| {
                        was.iter().any(|c| {
                            c.block_type == "poll_option" && changes.fields.contains_key(&c.id)
                        })
                    });
                if options_touched {
                    let was_opt_ids: Vec<&str> = changes.inside.get(poll_id).map_or_else(
                        || now_opt_ids.clone(),
                        |children| {
                            children
                                .iter()
                                .filter(|c| c.block_type == "poll_option")
                                .map(|c| c.id.as_str())
                                .collect()
                        },
                    );
                    let (was_options, was_total_votes, was_voters) =
                        build_options_snapshot(&was_opt_ids, true);
                    let was_voter_count = i64::try_from(was_voters.len()).unwrap_or(i64::MAX);
                    let was_voters_val =
                        Value::Array(was_voters.into_iter().map(Value::String).collect());
                    if was_options != now_options {
                        previous.insert(
                            Location::field(poll_id.clone(), "options".to_owned()),
                            Some(was_options),
                        );
                    }
                    if was_total_votes != now_total_votes {
                        previous.insert(
                            Location::field(poll_id.clone(), "total_votes".to_owned()),
                            Some(Value::from(was_total_votes)),
                        );
                    }
                    if was_voter_count != now_voter_count {
                        previous.insert(
                            Location::field(poll_id.clone(), "voter_count".to_owned()),
                            Some(Value::from(was_voter_count)),
                        );
                    }
                    if was_voters_val != now_voters_val {
                        previous.insert(
                            Location::field(poll_id.clone(), "voters".to_owned()),
                            Some(was_voters_val),
                        );
                    }
                }
            }
        }
        if !recurring_task_blocks.is_empty() {
            let txn = self.doc.transact();
            let entries_view = self.read_entries_view();
            let mut completion_ids: BTreeSet<String> = BTreeSet::new();
            for task_id in &recurring_task_blocks {
                if let Some(children) = entries_view.get(task_id) {
                    for child in children {
                        if child.block_type == "recurring_completion" {
                            completion_ids.insert(child.id.clone());
                        }
                    }
                }
                if let Some(was_children) = changes.inside.get(task_id) {
                    for child in was_children {
                        if child.block_type == "recurring_completion" {
                            completion_ids.insert(child.id.clone());
                        }
                    }
                }
            }
            let mut raw_by_task: BTreeMap<String, BTreeMap<String, Value>> = BTreeMap::new();
            let mut raw_by_completion: BTreeMap<String, BTreeMap<String, Value>> = BTreeMap::new();
            for (key, value) in self.fields.iter(&txn) {
                let (Some((block, field)), yrs::Out::Any(val)) = (split_field_key(key), value)
                else {
                    continue;
                };
                if recurring_task_blocks.contains(block) {
                    if let Ok(json_val) = any_to_json(val) {
                        raw_by_task
                            .entry(block.to_owned())
                            .or_default()
                            .insert(field.to_owned(), json_val);
                    }
                } else if completion_ids.contains(block)
                    && let Ok(json_val) = any_to_json(val)
                {
                    raw_by_completion
                        .entry(block.to_owned())
                        .or_default()
                        .insert(field.to_owned(), json_val);
                }
            }
            let build_block_json = |id: &str,
                                    block_type: &str,
                                    raw: Option<&BTreeMap<String, Value>>,
                                    reverse: Option<&BTreeMap<String, Option<Value>>>|
             -> Value {
                let mut map = serde_json::Map::new();
                map.insert("id".to_owned(), Value::String(id.to_owned()));
                map.insert("type".to_owned(), Value::String(block_type.to_owned()));
                if let Some(fields) = raw {
                    for (k, v) in fields {
                        map.insert(k.clone(), v.clone());
                    }
                }
                if let Some(changed) = reverse {
                    for (k, before_val) in changed {
                        match before_val {
                            Some(val) => {
                                map.insert(k.clone(), val.clone());
                            }
                            None => {
                                map.remove(k);
                            }
                        }
                    }
                }
                Value::Object(map)
            };
            let snapshot_fields = |task_id: &str,
                                   parent_id: &str,
                                   task: &planrs_automation::RecurringTaskRecord,
                                   eval: &planrs_automation::RecurringTaskEvaluation|
             -> [(&'static str, Value); 17] {
                [
                    ("_task_id", Value::String(task_id.to_owned())),
                    ("_recurring_block_id", Value::String(parent_id.to_owned())),
                    ("title", Value::String(task.title.clone())),
                    ("status", Value::String(eval.status.to_owned())),
                    (
                        "assignee",
                        Value::String(eval.assignee.clone().unwrap_or_default()),
                    ),
                    (
                        "next_assignee",
                        Value::String(eval.next_assignee.clone().unwrap_or_default()),
                    ),
                    ("due_at", Value::String(eval.due_at.clone())),
                    ("completed_count", Value::from(eval.completed_count)),
                    (
                        "last_completed_by",
                        Value::String(eval.last_completed_by.clone().unwrap_or_default()),
                    ),
                    (
                        "last_completed_at",
                        Value::String(eval.last_completed_at.clone()),
                    ),
                    (
                        "schedule",
                        planrs_automation::serialize_recurring_schedule(&task.schedule),
                    ),
                    ("schedule_mode", Value::String(task.schedule_mode.clone())),
                    ("rotation_mode", Value::String(task.rotation_mode.clone())),
                    ("pool_mode", Value::String(task.pool_mode.clone())),
                    (
                        "assignees",
                        Value::Array(task.assignees.iter().cloned().map(Value::String).collect()),
                    ),
                    ("rotate_after", Value::from(task.rotate_after)),
                    (
                        "history",
                        planrs_automation::format_recurring_history(&task.completions),
                    ),
                ]
            };
            let writers = self.document_writers.as_deref();
            for task_id in &recurring_task_blocks {
                let parent_id = match self.block_parents.get(&txn, task_id) {
                    Some(yrs::Out::Any(Any::String(parent))) => parent.to_string(),
                    _ => changes
                        .inside
                        .iter()
                        .find_map(|(parent, children)| {
                            children
                                .iter()
                                .any(|c| c.id == *task_id)
                                .then(|| parent.clone())
                        })
                        .unwrap_or_default(),
                };
                let now_comp_ids: Vec<&str> =
                    entries_view.get(task_id).map_or_default(|children| {
                        children
                            .iter()
                            .filter(|c| c.block_type == "recurring_completion")
                            .map(|c| c.id.as_str())
                            .collect()
                    });
                let now_completions: Vec<Value> = now_comp_ids
                    .iter()
                    .map(|comp_id| {
                        build_block_json(
                            comp_id,
                            "recurring_completion",
                            raw_by_completion.get(*comp_id),
                            None,
                        )
                    })
                    .collect();
                let now_task_json =
                    build_block_json(task_id, "recurring_task", raw_by_task.get(task_id), None);
                let now_fields: Option<[(&'static str, Value); 17]> =
                    planrs_automation::parse_recurring_task_block(
                        &now_task_json,
                        &parent_id,
                        &now_completions,
                    )
                    .map(|task| {
                        let eval = planrs_automation::evaluate_recurring_task(&task, now, writers);
                        snapshot_fields(task_id, &parent_id, &task, &eval)
                    });
                if let Some(ref fields) = now_fields {
                    for (name, val) in fields {
                        stored.insert(
                            Location::field(task_id.clone(), (*name).to_owned()),
                            val.clone(),
                        );
                    }
                }
                let was_comp_ids: Vec<&str> = changes.inside.get(task_id).map_or_else(
                    || now_comp_ids.clone(),
                    |children| {
                        children
                            .iter()
                            .filter(|c| c.block_type == "recurring_completion")
                            .map(|c| c.id.as_str())
                            .collect()
                    },
                );
                let task_touched = changes.fields.contains_key(task_id)
                    || changes.inside.contains_key(task_id)
                    || now_comp_ids
                        .iter()
                        .any(|comp_id| changes.fields.contains_key(*comp_id))
                    || was_comp_ids
                        .iter()
                        .any(|comp_id| changes.fields.contains_key(*comp_id));
                if task_touched {
                    let was_completions: Vec<Value> = was_comp_ids
                        .iter()
                        .map(|comp_id| {
                            build_block_json(
                                comp_id,
                                "recurring_completion",
                                raw_by_completion.get(*comp_id),
                                changes.fields.get(*comp_id),
                            )
                        })
                        .collect();
                    let was_task_json = build_block_json(
                        task_id,
                        "recurring_task",
                        raw_by_task.get(task_id),
                        changes.fields.get(task_id),
                    );
                    let was_fields: Option<[(&'static str, Value); 17]> =
                        planrs_automation::parse_recurring_task_block(
                            &was_task_json,
                            &parent_id,
                            &was_completions,
                        )
                        .map(|task| {
                            let eval =
                                planrs_automation::evaluate_recurring_task(&task, now, writers);
                            snapshot_fields(task_id, &parent_id, &task, &eval)
                        });
                    match (&now_fields, &was_fields) {
                        (Some(now_arr), Some(was_arr)) => {
                            for ((name, now_val), (_, was_val)) in
                                now_arr.iter().zip(was_arr.iter())
                            {
                                if now_val != was_val {
                                    previous.insert(
                                        Location::field(task_id.clone(), (*name).to_owned()),
                                        Some(was_val.clone()),
                                    );
                                }
                            }
                        }
                        (Some(now_arr), None) => {
                            for (name, _) in now_arr {
                                previous.insert(
                                    Location::field(task_id.clone(), (*name).to_owned()),
                                    None,
                                );
                            }
                        }
                        (None, Some(was_arr)) => {
                            for (name, was_val) in was_arr {
                                previous.insert(
                                    Location::field(task_id.clone(), (*name).to_owned()),
                                    Some(was_val.clone()),
                                );
                            }
                        }
                        (None, None) => {}
                    }
                }
            }
        }
        Ok((stored, previous))
    }
    pub fn rewrite_automation_ids(
        &mut self,
        ids: &BTreeMap<String, String>,
    ) -> Result<bool, CrdtError> {
        if ids.is_empty() {
            return Ok(false);
        }
        let mut updates = Vec::new();
        for (id, value) in self.automations() {
            let moved = planrs_automation::rewrite_ids(&value, ids);
            if moved == value {
                continue;
            }
            let moved = json_to_any(&moved)?;
            updates.push((id, moved));
        }
        if updates.is_empty() {
            return Ok(false);
        }
        let mut txn = self.doc.transact_mut();
        for (id, moved) in updates {
            self.automations.try_update(&mut txn, id.as_str(), moved);
        }
        Ok(true)
    }
    pub fn rewrite_automation_document_id(
        &mut self,
        old_doc_id: &str,
        new_doc_id: &str,
    ) -> Result<bool, CrdtError> {
        if old_doc_id == new_doc_id || old_doc_id.is_empty() || new_doc_id.is_empty() {
            return Ok(false);
        }
        let ids = BTreeMap::from([(old_doc_id.to_owned(), new_doc_id.to_owned())]);
        self.rewrite_automation_ids(&ids)
    }
    fn rewrite_poll_deadline_document_id(
        &self,
        old_doc_id: &str,
        new_doc_id: &str,
    ) -> Result<bool, CrdtError> {
        if old_doc_id == new_doc_id || old_doc_id.is_empty() || new_doc_id.is_empty() {
            return Ok(false);
        }
        let mut updates = Vec::new();
        {
            let txn = self.doc.transact();
            for (id, value) in self.page_blocks.iter(&txn) {
                if Self::stored_block_type(&value) != "poll" {
                    continue;
                }
                let yrs::Out::Any(record) = value else {
                    continue;
                };
                let Ok(mut block) = any_to_json(record) else {
                    continue;
                };
                let Some(poll) = block.get_mut("poll").and_then(Value::as_object_mut) else {
                    continue;
                };
                let mut changed = false;
                if let Some(deadline_ref) =
                    poll.get_mut("deadlineRef").and_then(Value::as_object_mut)
                    && let Some(Value::String(doc_id)) = deadline_ref.get_mut("$ref")
                    && doc_id.trim().eq_ignore_ascii_case(old_doc_id)
                    && doc_id.as_str() != new_doc_id
                {
                    new_doc_id.clone_into(doc_id);
                    changed = true;
                }
                if let Some(deadline) = poll.get_mut("deadline").and_then(Value::as_object_mut) {
                    for key in ["documentId", "$ref"] {
                        if let Some(Value::String(doc_id)) = deadline.get_mut(key)
                            && doc_id.trim().eq_ignore_ascii_case(old_doc_id)
                            && doc_id.as_str() != new_doc_id
                        {
                            new_doc_id.clone_into(doc_id);
                            changed = true;
                        }
                    }
                }
                if changed {
                    updates.push((id.to_owned(), json_to_any(&block)?));
                }
            }
        }
        if updates.is_empty() {
            return Ok(false);
        }
        let mut txn = self.doc.transact_mut();
        for (id, moved) in updates {
            self.page_blocks.try_update(&mut txn, id.as_str(), moved);
        }
        Ok(true)
    }
    pub fn prepare_for_clone(
        &mut self,
        old_doc_id: &str,
        new_doc_id: &str,
    ) -> Result<bool, CrdtError> {
        let rewrote = self.rewrite_automation_document_id(old_doc_id, new_doc_id)?;
        let rewrote_polls = self.rewrite_poll_deadline_document_id(old_doc_id, new_doc_id)?;
        let cleared = self.clear_automation_traces();
        Ok(rewrote || rewrote_polls || cleared)
    }
    pub fn set_page_id(&mut self, id: &str) {
        self.automation_page = Some(id.to_owned());
        self.block_dependent_plugin_trigger_cache
            .store(BLOCK_PLUGIN_TRIGGER_UNKNOWN, Ordering::Relaxed);
    }
    pub fn set_actor_id(&mut self, actor: Option<&str>) {
        self.automation_actor = actor.and_then(planrs_automation::normalize_uuid);
    }
    pub fn set_document_writers(&mut self, writers: Option<Vec<String>>) {
        self.document_writers = writers;
    }
    pub fn set_automation_labels(&mut self, labels: BTreeMap<String, String>) {
        self.automation_labels = labels;
    }
    pub fn set_automation_users(&mut self, users: BTreeMap<String, String>) {
        self.automation_users = users;
    }
    pub fn set_automation_groups(&mut self, groups: BTreeMap<String, Vec<String>>) {
        self.automation_groups = groups;
    }
    fn labels_for(&self, automation: &planrs_automation::Automation) -> BTreeMap<String, String> {
        let mut labels = planrs_automation::labels_of(automation);
        labels.extend(
            self.automation_labels
                .iter()
                .map(|(name, label)| (name.clone(), label.clone())),
        );
        labels
    }
    pub fn automation_handles(
        &self,
        value: &Value,
        this: &str,
        page: &str,
    ) -> Result<BTreeMap<String, planrs_automation::Handle>, String> {
        let mut automation = planrs_automation::parse(value)?;
        planrs_automation::resolve(&mut automation, page, &|node| {
            self.automation_lookup(this, page, node)
        });
        Ok(automation.context)
    }
    pub fn parse_automation(&self, value: &Value) -> Result<planrs_automation::Automation, String> {
        if !planrs_automation::has_rules(value) {
            return planrs_automation::parse(value);
        }
        let mut automation = planrs_automation::parse(value)?;
        let page = self
            .automation_page
            .clone()
            .or_else(|| self.declared_page().map(str::to_owned))
            .unwrap_or_default();
        planrs_automation::resolve(&mut automation, &page, &|node| {
            self.automation_lookup(&page, &page, node)
        });
        Ok(automation)
    }
    fn columns_from_inside(
        inside: &[Value],
        preferred_row: Option<&str>,
    ) -> Vec<planrs_automation::TableColumn> {
        let rows: Vec<&serde_json::Map<String, Value>> = inside
            .iter()
            .filter_map(Value::as_object)
            .filter(|block| block.get("type").and_then(Value::as_str) == Some("row"))
            .collect();
        let preferred = preferred_row.and_then(|row_id| {
            rows.iter()
                .copied()
                .find(|row| row.get("id").and_then(Value::as_str) == Some(row_id))
        });
        let cell_item_type = |row: &serde_json::Map<String, Value>, col_id: &str| {
            row.get(col_id)
                .filter(|cell| cell.get("type").and_then(Value::as_str) == Some("list"))
                .and_then(|cell| cell.get("item_type"))
                .and_then(|kind| {
                    serde_json::from_value::<planrs_automation::ValueType>(kind.clone()).ok()
                })
        };
        inside
            .iter()
            .filter_map(Value::as_object)
            .filter(|block| block.get("type").and_then(Value::as_str) == Some("column"))
            .filter_map(|col| {
                let id = col.get("id").and_then(Value::as_str)?.to_owned();
                let name = col
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                let col_type = col
                    .get("columnType")
                    .and_then(Value::as_str)
                    .unwrap_or("string");
                let value_type = serde_json::from_value::<planrs_automation::ValueType>(
                    Value::String(col_type.to_owned()),
                )
                .unwrap_or(planrs_automation::ValueType::String);
                let item_type = if value_type == planrs_automation::ValueType::List {
                    preferred
                        .and_then(|row| cell_item_type(row, &id))
                        .or_else(|| rows.iter().find_map(|row| cell_item_type(row, &id)))
                } else {
                    None
                };
                Some(planrs_automation::TableColumn {
                    id,
                    name,
                    value_type,
                    item_type,
                })
            })
            .collect()
    }
    pub fn automation_lookup(
        &self,
        this: &str,
        page: &str,
        value: &planrs_richtext::expression::ValueNode,
    ) -> planrs_automation::Lookup {
        use planrs_automation::Lookup;
        use planrs_richtext::expression::ValueAt;
        if value.doc != this {
            return if this == page
                && !page.is_empty()
                && matches!(value.at, ValueAt::Property { .. })
            {
                Lookup::Unloaded
            } else {
                Lookup::Gone
            };
        }
        let own = this == page;
        match &value.at {
            ValueAt::Property { property } => self
                .properties_by_id()
                .ok()
                .and_then(|properties| properties.into_iter().find(|held| held.id == *property))
                .map_or(Lookup::Gone, |held| {
                    Lookup::Found(planrs_automation::property_handle(
                        &held.name,
                        (!own).then_some(this),
                        &held.value,
                    ))
                }),
            ValueAt::Block { block } if own => {
                let txn = self.doc.transact();
                let kind = self.shown_block_type(&txn, block);
                match kind.as_deref() {
                    Some("checklist") => Lookup::Found(planrs_automation::checklist_handle(block)),
                    Some("entry") => Lookup::Found(planrs_automation::entry_handle(block)),
                    Some("table") => {
                        drop(txn);
                        let inside = self.blocks_inside(block).unwrap_or_default();
                        let columns = Self::columns_from_inside(&inside, None);
                        Lookup::Found(planrs_automation::table_handle(block, &columns))
                    }
                    Some("comments") => {
                        let title = self
                            .page_blocks
                            .get(&txn, block)
                            .and_then(|out| match out {
                                yrs::Out::Any(val) => any_to_json(val).ok(),
                                _ => None,
                            })
                            .and_then(|val| {
                                val.get("comments")?
                                    .get("title")?
                                    .as_str()
                                    .map(str::to_owned)
                            });
                        Lookup::Found(planrs_automation::comments_handle(block, title.as_deref()))
                    }
                    Some("poll") => {
                        let question = self
                            .page_blocks
                            .get(&txn, block)
                            .and_then(|out| match out {
                                yrs::Out::Any(val) => any_to_json(val).ok(),
                                _ => None,
                            })
                            .and_then(|val| {
                                val.get("poll")?
                                    .get("question")?
                                    .as_str()
                                    .map(str::to_owned)
                            });
                        Lookup::Found(planrs_automation::poll_handle(block, question.as_deref()))
                    }
                    Some("recurring") => {
                        let title = self
                            .page_blocks
                            .get(&txn, block)
                            .and_then(|out| match out {
                                yrs::Out::Any(val) => any_to_json(val).ok(),
                                _ => None,
                            })
                            .and_then(|val| {
                                val.get("recurring")?
                                    .get("title")?
                                    .as_str()
                                    .map(str::to_owned)
                            });
                        Lookup::Found(planrs_automation::recurring_handle(block, title.as_deref()))
                    }
                    Some("recurring_task") => {
                        let title =
                            self.fields
                                .get(&txn, &field_key(block, "title"))
                                .and_then(|out| match out {
                                    yrs::Out::Any(Any::String(text)) => Some(text.to_string()),
                                    _ => None,
                                });
                        Lookup::Found(planrs_automation::recurring_task_handle(
                            block,
                            title.as_deref(),
                        ))
                    }
                    _ => Lookup::Gone,
                }
            }
            ValueAt::Field { block, field } if own => {
                let txn = self.doc.transact();
                match self.shown_block_type(&txn, block).as_deref() {
                    Some("entry") => planrs_automation::entry_field_handle(block, field)
                        .map_or(Lookup::Gone, Lookup::Found),
                    Some("poll") => {
                        let question = self
                            .page_blocks
                            .get(&txn, block)
                            .and_then(|out| match out {
                                yrs::Out::Any(val) => any_to_json(val).ok(),
                                _ => None,
                            })
                            .and_then(|val| {
                                val.get("poll")?
                                    .get("question")?
                                    .as_str()
                                    .map(str::to_owned)
                            });
                        planrs_automation::poll_field_handle(block, field, question.as_deref())
                            .map_or(Lookup::Gone, Lookup::Found)
                    }
                    Some("recurring_task") => {
                        let title =
                            self.fields
                                .get(&txn, &field_key(block, "title"))
                                .and_then(|out| match out {
                                    yrs::Out::Any(Any::String(text)) => Some(text.to_string()),
                                    _ => None,
                                });
                        planrs_automation::recurring_task_field_handle(
                            block,
                            field,
                            title.as_deref(),
                        )
                        .map_or(Lookup::Gone, Lookup::Found)
                    }
                    _ => Lookup::Gone,
                }
            }
            ValueAt::Row { block, row } if own => {
                if self
                    .shown_block_type(&self.doc.transact(), block)
                    .as_deref()
                    != Some("table")
                {
                    return Lookup::Gone;
                }
                let inside = self.blocks_inside(block).unwrap_or_default();
                let has_row = inside.iter().any(|child| {
                    page_block_id(child) == Some(row.as_str())
                        && child.get("type").and_then(Value::as_str) == Some("row")
                });
                if !has_row {
                    return Lookup::Gone;
                }
                let columns = Self::columns_from_inside(&inside, Some(row));
                Lookup::Found(planrs_automation::table_row_handle(row, &columns))
            }
            ValueAt::Cell { block, row, column } if own => {
                if self
                    .shown_block_type(&self.doc.transact(), block)
                    .as_deref()
                    != Some("table")
                {
                    return Lookup::Gone;
                }
                let inside = self.blocks_inside(block).unwrap_or_default();
                let has_row = inside.iter().any(|child| {
                    page_block_id(child) == Some(row.as_str())
                        && child.get("type").and_then(Value::as_str) == Some("row")
                });
                if !has_row {
                    return Lookup::Gone;
                }
                let columns = Self::columns_from_inside(&inside, Some(row));
                columns
                    .into_iter()
                    .find(|col| col.id == *column)
                    .map_or(Lookup::Gone, |col| {
                        Lookup::Found(planrs_automation::table_cell_handle(row, &col))
                    })
            }
            ValueAt::Block { .. }
            | ValueAt::Field { .. }
            | ValueAt::Row { .. }
            | ValueAt::Cell { .. } => Lookup::Gone,
        }
    }
    fn misnamed_block(&self, automation: &planrs_automation::Automation) -> Option<String> {
        use planrs_automation::Handle;
        let labels = if automation.rules.is_empty() {
            BTreeMap::new()
        } else {
            self.labels_for(automation)
        };
        let label = |variable: &str, handle: &Handle| {
            handle
                .label()
                .or_else(|| labels.get(variable).map(String::as_str))
                .unwrap_or(variable)
                .to_owned()
        };
        let shown_types = self.shown_block_types(&self.doc.transact());
        for (variable, handle) in &automation.context {
            if handle.is_poll_in_page() || handle.is_poll_field_in_page() {
                if let Some(block) = handle.poll_block() {
                    match shown_types.get(block).map(String::as_str) {
                        Some("poll") => {}
                        None => {
                            let poll = label(variable, handle);
                            return Some(format!("its poll ‘{poll}’ is no longer on this page"));
                        }
                        Some(_) => {
                            let poll = label(variable, handle);
                            return Some(format!("its poll ‘{poll}’ names no poll of this page"));
                        }
                    }
                }
                continue;
            }
            if handle.is_recurring_task_in_page() || handle.is_recurring_task_field_in_page() {
                if let Some(block) = handle.recurring_task_block() {
                    match shown_types.get(block).map(String::as_str) {
                        Some("recurring_task") => {}
                        None => {
                            let task = label(variable, handle);
                            return Some(format!(
                                "its recurring task ‘{task}’ is no longer on this page"
                            ));
                        }
                        Some(_) => {
                            let task = label(variable, handle);
                            return Some(format!(
                                "its recurring task ‘{task}’ names no recurring task of this page"
                            ));
                        }
                    }
                }
                continue;
            }
            let Handle::List {
                block,
                in_page: true,
                ..
            } = handle
            else {
                continue;
            };
            let expected = match handle.source_kind() {
                Some("table") => "table",
                Some("comments") => "comments",
                Some("recurring") => "recurring",
                _ => "checklist",
            };
            match shown_types.get(block.trim()).map(String::as_str) {
                Some(kind) if kind == expected => {}
                None => {
                    let list = label(variable, handle);
                    return Some(format!("its list ‘{list}’ is no longer on this page"));
                }
                Some(_) => {
                    let list = label(variable, handle);
                    return Some(format!(
                        "its list ‘{list}’ names no {expected} of this page"
                    ));
                }
            }
        }
        let entries: Vec<(&str, &Handle, bool, String)> = automation
            .context
            .iter()
            .filter(|(_, handle)| {
                !handle.is_poll_in_page()
                    && !handle.is_poll_field_in_page()
                    && !handle.is_recurring_task_in_page()
                    && !handle.is_recurring_task_field_in_page()
            })
            .flat_map(|(variable, handle)| {
                let row_handle = matches!(handle.source_kind(), Some("row" | "cell"));
                handle.slots().into_iter().filter_map(move |(_, slot)| {
                    let is_row = row_handle || slot.is_typed_cell();
                    slot.location()
                        .block
                        .map(|block| (variable.as_str(), handle, is_row, block))
                })
            })
            .collect();
        if entries.is_empty() {
            return None;
        }
        let view = self.read_entries_view();
        let in_checklists: BTreeSet<&str> = view
            .iter()
            .filter(|(parent, _)| {
                shown_types.get(parent.as_str()).map(String::as_str) == Some("checklist")
            })
            .flat_map(|(_, entries)| {
                entries
                    .iter()
                    .filter(|entry| entry.block_type == "entry")
                    .map(|entry| entry.id.as_str())
            })
            .collect();
        let in_tables: BTreeSet<&str> = view
            .iter()
            .filter(|(parent, _)| {
                shown_types.get(parent.as_str()).map(String::as_str) == Some("table")
            })
            .flat_map(|(_, entries)| {
                entries
                    .iter()
                    .filter(|entry| entry.block_type == "row")
                    .map(|entry| entry.id.as_str())
            })
            .collect();
        let (variable, handle, is_row, block) =
            entries.into_iter().find(|(_, _, is_row, block)| {
                if *is_row {
                    !in_tables.contains(block.as_str())
                } else {
                    !in_checklists.contains(block.as_str())
                }
            })?;
        let entry = label(variable, handle);
        Some(if !shown_types.contains_key(&block) {
            if is_row {
                format!("its row ‘{entry}’ is no longer on this page")
            } else {
                format!("its entry ‘{entry}’ is no longer on this page")
            }
        } else if is_row {
            format!("its row ‘{entry}’ names no row of a table of this page")
        } else {
            format!("its entry ‘{entry}’ names no entry of a checklist of this page")
        })
    }
    #[expect(
        clippy::too_many_arguments,
        clippy::too_many_lines,
        reason = "orchestrates traced execution, guarded writes, and atomic trace recording"
    )]
    fn run_automation(
        &mut self,
        id: String,
        automation: &planrs_automation::Automation,
        fired: &planrs_automation::Fired,
        inputs: &RunInputs,
        now: i64,
        plugins: Option<planrs_automation::Answers<'_>>,
        origin: planrs_automation::TraceOrigin,
        clock: Option<planrs_automation::TraceClock<'_>>,
    ) -> AutomationRun {
        use planrs_automation::{
            AutomationTrace, TRACE_SCHEMA_VERSION, TraceStatus, TraceStep, TraceStepKind,
            TraceStepStatus, status_for_outcome, trigger_kind_for,
        };
        let name = automation.name.trim().to_owned();
        let trigger_kind = trigger_kind_for(automation, fired);
        let failed = |message: String| AutomationResult::Failed { message };
        let persist_trace = |doc: &mut Self,
                             status: TraceStatus,
                             duration_us: u64,
                             error: Option<String>,
                             truncated: bool,
                             steps: Vec<TraceStep>| {
            let trace = AutomationTrace {
                v: TRACE_SCHEMA_VERSION,
                run_id: String::new(),
                automation_id: id.clone(),
                origin,
                trigger_kind,
                status,
                started_at: now,
                duration_us,
                error,
                truncated,
                steps,
            };
            let recorded = doc.record_automation_trace(&id, &trace);
            #[cfg(feature = "server")]
            if let Err(error) = recorded {
                tracing::warn!(%error, automation_id = %id, "failed to record automation trace");
            }
            #[cfg(not(feature = "server"))]
            let _ = recorded;
        };
        if let Some(message) = self.misnamed_block(automation) {
            let step = TraceStep {
                index: 0,
                node_id: None,
                kind: TraceStepKind::Trigger,
                label: "Block check".to_owned(),
                status: TraceStepStatus::Error,
                branch: None,
                started_offset_us: 0,
                duration_us: 0,
                input: None,
                output: None,
                error: Some(message.clone()),
            };
            persist_trace(
                self,
                TraceStatus::Failed,
                0,
                Some(message.clone()),
                false,
                vec![step],
            );
            return AutomationRun {
                automation: id,
                name,
                result: failed(message),
            };
        }
        let scheduled = plugins.is_some();
        let labels = self.labels_for(automation);
        let contained_outcome = planrs_automation::with_user_names(&self.automation_users, || {
            planrs_automation::with_group_members(&self.automation_groups, || {
                planrs_automation::contained(|| {
                    if let Some(plugins) = plugins {
                        planrs_automation::run_answered_traced(
                            automation,
                            &inputs.stored,
                            &inputs.previous,
                            &inputs.members,
                            &inputs.before,
                            fired,
                            now,
                            plugins,
                            clock,
                            Some(&labels),
                        )
                    } else {
                        planrs_automation::run_in_traced(
                            automation,
                            &inputs.stored,
                            &inputs.previous,
                            &inputs.members,
                            &inputs.before,
                            fired,
                            now,
                            clock,
                            Some(&labels),
                        )
                        .map(|traced| planrs_automation::TracedRound {
                            round: planrs_automation::Round::Done {
                                outcome: traced.outcome,
                                made: Vec::new(),
                            },
                            steps: traced.steps,
                            duration_us: traced.duration_us,
                            truncated: traced.truncated,
                        })
                    }
                })
            })
        });
        let result = match contained_outcome {
            Err(panic_message) => {
                let step = TraceStep {
                    index: 0,
                    node_id: None,
                    kind: TraceStepKind::Write,
                    label: "Execution".to_owned(),
                    status: TraceStepStatus::Error,
                    branch: None,
                    started_offset_us: 0,
                    duration_us: 0,
                    input: None,
                    output: None,
                    error: Some(panic_message.clone()),
                };
                persist_trace(
                    self,
                    TraceStatus::Failed,
                    0,
                    Some(panic_message.clone()),
                    false,
                    vec![step],
                );
                failed(panic_message)
            }
            Ok(Err(traced_failure)) => {
                let message = planrs_automation::Failure {
                    problems: planrs_automation::labelled_problems(
                        traced_failure.failure.problems,
                        &labels,
                    ),
                }
                .to_string();
                persist_trace(
                    self,
                    TraceStatus::Failed,
                    traced_failure.duration_us,
                    Some(message.clone()),
                    traced_failure.truncated,
                    traced_failure.steps,
                );
                failed(message)
            }
            Ok(Ok(traced_round)) => match traced_round.round {
                planrs_automation::Round::Needs { call, part } if scheduled => {
                    AutomationResult::NeedsCall { call, part }
                }
                planrs_automation::Round::Needs { call, .. } => {
                    let message = format!(
                        "{}: a plugin is called only by the server, on a schedule or plugin trigger",
                        call.name()
                    );
                    persist_trace(
                        self,
                        TraceStatus::Failed,
                        traced_round.duration_us,
                        Some(message.clone()),
                        traced_round.truncated,
                        traced_round.steps,
                    );
                    failed(message)
                }
                planrs_automation::Round::Done {
                    outcome: planrs_automation::Outcome::Skipped { condition },
                    made,
                } => {
                    persist_trace(
                        self,
                        TraceStatus::Skipped,
                        traced_round.duration_us,
                        None,
                        traced_round.truncated,
                        traced_round.steps,
                    );
                    AutomationResult::Skipped { condition, made }
                }
                planrs_automation::Round::Done {
                    outcome: planrs_automation::Outcome::Ran { writes },
                    made,
                } => {
                    let (write_result, write_us) = if writes.is_empty() {
                        (Ok(Vec::new()), 0)
                    } else {
                        let write_start = clock.map(|f| f());
                        let res = self.write_automation_properties(&writes, now);
                        let elapsed = write_start
                            .zip(clock)
                            .map_or(0, |(t0, f)| f().saturating_sub(t0));
                        (res, elapsed)
                    };
                    match write_result {
                        Ok(written) => {
                            let changed: Vec<String> = written
                                .into_iter()
                                .filter_map(|index| writes.get(index))
                                .map(|write| written_label(automation, &inputs.members, write))
                                .collect();
                            let mut steps = traced_round.steps;
                            let mut truncated = traced_round.truncated;
                            let total_us = attribute_crdt_write_timing(
                                &mut steps,
                                traced_round.duration_us,
                                write_us,
                                &mut truncated,
                                &changed,
                            );
                            persist_trace(self, TraceStatus::Ran, total_us, None, truncated, steps);
                            AutomationResult::Ran { changed, made }
                        }
                        Err(error) => {
                            let msg = error.to_string();
                            let mut steps = traced_round.steps;
                            let mut truncated = traced_round.truncated;
                            let total_us = push_apply_writes_error(
                                &mut steps,
                                traced_round.duration_us,
                                write_us,
                                &mut truncated,
                                &msg,
                            );
                            persist_trace(
                                self,
                                TraceStatus::Failed,
                                total_us,
                                Some(msg.clone()),
                                truncated,
                                steps,
                            );
                            failed(msg)
                        }
                    }
                }
                planrs_automation::Round::Done {
                    outcome:
                        ref outcome @ planrs_automation::Outcome::Rules {
                            ref rules,
                            ref writes,
                            ref notifications,
                        },
                    made,
                } => {
                    let trace_status = status_for_outcome(outcome);
                    let rules = rules.clone();
                    let writes = writes.clone();
                    let notifications = notifications.clone();
                    let (write_result, write_us) = if writes.is_empty() {
                        (Ok(Vec::new()), 0)
                    } else {
                        let write_start = clock.map(|f| f());
                        let res = self.write_automation_properties(&writes, now);
                        let elapsed = write_start
                            .zip(clock)
                            .map_or(0, |(t0, f)| f().saturating_sub(t0));
                        (res, elapsed)
                    };
                    match write_result {
                        Ok(written) => {
                            let changed: Vec<String> = written
                                .into_iter()
                                .filter_map(|index| writes.get(index))
                                .map(|write| {
                                    planrs_automation::dsl::document::labelled(
                                        &written_label(automation, &inputs.members, write),
                                        &labels,
                                    )
                                })
                                .collect();
                            let mut steps = traced_round.steps;
                            let mut truncated = traced_round.truncated;
                            let total_us = attribute_crdt_write_timing(
                                &mut steps,
                                traced_round.duration_us,
                                write_us,
                                &mut truncated,
                                &changed,
                            );
                            persist_trace(self, trace_status, total_us, None, truncated, steps);
                            AutomationResult::Rules {
                                rules,
                                changed,
                                made,
                                notifications,
                            }
                        }
                        Err(error) => {
                            let msg = error.to_string();
                            let mut steps = traced_round.steps;
                            let mut truncated = traced_round.truncated;
                            let total_us = push_apply_writes_error(
                                &mut steps,
                                traced_round.duration_us,
                                write_us,
                                &mut truncated,
                                &msg,
                            );
                            persist_trace(
                                self,
                                TraceStatus::Failed,
                                total_us,
                                Some(msg.clone()),
                                truncated,
                                steps,
                            );
                            failed(msg)
                        }
                    }
                }
            },
        };
        AutomationRun {
            automation: id,
            name,
            result,
        }
    }
    fn next_entry_id(
        &self,
        txn: &yrs::Transaction<'_>,
        now: i64,
        used: &mut std::collections::HashSet<String>,
    ) -> Result<String, CrdtError> {
        let millis = u64::try_from(now.max(0)).unwrap_or(0);
        for _ in 0..8 {
            let mut rand_bytes = [0u8; 10];
            getrandom::getrandom(&mut rand_bytes).map_err(|_| {
                CrdtError::InvalidAutomation("could not allocate a checklist entry id".to_owned())
            })?;
            let id = uuid::Builder::from_unix_timestamp_millis(millis, &rand_bytes)
                .into_uuid()
                .to_string();
            if !self.page_blocks.contains_key(txn, &id) && used.insert(id.clone()) {
                return Ok(id);
            }
        }
        Err(CrdtError::InvalidAutomation(
            "could not allocate a checklist entry id".to_owned(),
        ))
    }

    pub fn write_automation_properties(
        &mut self,
        writes: &[planrs_automation::Write],
        now: i64,
    ) -> Result<Vec<usize>, CrdtError> {
        struct EntryUpdate {
            id: String,
            checked: bool,
            label: Option<planrs_richtext::Parsed>,
        }
        type ParsedTableRow = BTreeMap<String, (Option<Value>, Option<Any>)>;
        struct TableRowUpdate {
            id: String,
            cells: Vec<(String, Option<Any>)>,
        }
        enum Planned<'a> {
            Property(&'a str, Option<Any>),
            ById(property_ids::WriteById, Option<Any>),
            Field(String, Any),
            RemoveField(String),
            Label(String, planrs_richtext::Parsed),
            AppendEntry {
                parent: String,
                block: BlockWrite,
            },
            ReplaceChecklist {
                parent: String,
                updates: Vec<EntryUpdate>,
                appends: Vec<BlockWrite>,
                removals: Vec<String>,
            },
            ReplaceTable {
                parent: String,
                updates: Vec<TableRowUpdate>,
                appends: Vec<BlockWrite>,
                removals: Vec<String>,
            },
            AppendComment {
                parent: String,
                block: BlockWrite,
                author: String,
                mentions: Vec<String>,
            },
            AppendRecurringTask {
                parent: String,
                block: BlockWrite,
            },
            PollClosed {
                block: String,
                record: Any,
            },
            Unchanged,
        }
        let refused = |message: String| CrdtError::InvalidAutomation(message);
        let parse_comment = |val: &Value| -> Result<(String, Option<String>), CrdtError> {
            let (raw_body, raw_reply_to) = match val {
                Value::String(text) => (text.as_str(), None),
                Value::Object(map) => {
                    let mut body: Option<&str> = None;
                    let mut reply_to: Option<&str> = None;
                    for (key, field_val) in map {
                        match key.as_str() {
                            "body" => match field_val {
                                Value::String(text) => body = Some(text.as_str()),
                                _ => {
                                    return Err(refused("a comment's 'body' must be text".into()));
                                }
                            },
                            "reply_to" => match field_val {
                                Value::String(text) => reply_to = Some(text.as_str()),
                                Value::Null => reply_to = None,
                                _ => {
                                    return Err(refused(
                                        "a comment's 'reply_to' must be text or blank".into(),
                                    ));
                                }
                            },
                            other => {
                                return Err(refused(format!("'{other}' is no field of a comment")));
                            }
                        }
                    }
                    let Some(body) = body else {
                        return Err(refused("a comment write requires a 'body' field".into()));
                    };
                    (body, reply_to)
                }
                _ => {
                    return Err(refused(
                        "a comment write needs text or { body, reply_to }".into(),
                    ));
                }
            };
            let body = raw_body.trim();
            let plain = planrs_automation::comment_body_plain_text(body);
            if body.is_empty() || plain.is_empty() {
                return Err(refused("a comment body cannot be blank".into()));
            }
            if plain.chars().count() > planrs_automation::MAX_COMMENT_BODY_CHARS
                || body.chars().count() > planrs_automation::MAX_COMMENT_HTML_CHARS
            {
                return Err(refused(format!(
                    "a comment body cannot exceed {} characters",
                    planrs_automation::MAX_COMMENT_BODY_CHARS
                )));
            }
            let reply_to = raw_reply_to
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            Ok((body.to_owned(), reply_to))
        };
        let parse_entry = |val: &Value| -> Result<(String, bool), CrdtError> {
            let Value::Object(map) = val else {
                return Err(refused(
                    "a checklist entry write needs an object ({ label, checked })".into(),
                ));
            };
            let mut label = String::new();
            let mut checked = false;
            for (key, field_val) in map {
                match key.as_str() {
                    "label" => match field_val {
                        Value::String(text) => label.clone_from(text),
                        Value::Null => {}
                        _ => {
                            return Err(refused("a checklist entry's 'label' must be text".into()));
                        }
                    },
                    "checked" => match field_val {
                        Value::Bool(tick) => checked = *tick,
                        Value::Null => {}
                        _ => {
                            return Err(refused(
                                "a checklist entry's 'checked' must be true or false".into(),
                            ));
                        }
                    },
                    other => {
                        return Err(refused(format!(
                            "'{other}' is no field of a checklist entry"
                        )));
                    }
                }
            }
            Ok((label, checked))
        };
        let mut planned = Vec::with_capacity(writes.len());
        let mut allocated_entries = std::collections::HashSet::new();
        let mut checklist_entries: std::collections::HashMap<String, Vec<String>> =
            std::collections::HashMap::new();
        let mut table_rows: std::collections::HashMap<String, Vec<String>> =
            std::collections::HashMap::new();
        let mut comments_by_section: std::collections::HashMap<
            String,
            std::collections::HashMap<String, Option<String>>,
        > = std::collections::HashMap::new();
        let mut poll_records: std::collections::HashMap<String, serde_json::Map<String, Value>> =
            std::collections::HashMap::new();
        let mut mutated_entry_labels = std::collections::HashSet::new();
        let by_id = self.reads_properties_by_id();
        let mut run = property_ids::ByIdRun::default();
        {
            let txn = self.doc.transact();
            let shown_types = if writes.iter().any(|write| write.block.is_some()) {
                self.shown_block_types(&txn)
            } else {
                std::collections::HashMap::new()
            };
            let mut cached_shown: Option<ShownBlocks> = None;
            let mut row_tables = None;
            for write in writes {
                let name = write.property.trim();
                match (&write.document, &write.block) {
                    (Some(_), Some(_)) => {
                        return Err(refused(format!(
                            "the write of '{name}' names a document and a block"
                        )));
                    }
                    (Some(_), None) => {
                        return Err(refused(
                            "a write of another document's value reached this one".into(),
                        ));
                    }
                    (None, Some(block)) => {
                        let Some(block_type) = shown_types.get(block.as_str()).map(String::as_str)
                        else {
                            return Err(refused(format!(
                                "'{name}' is a field of a block the page no longer shows"
                            )));
                        };
                        let special_flags = u8::from(write.append_entry)
                            + u8::from(write.replace_checklist)
                            + u8::from(write.replace_table)
                            + u8::from(write.append_comment)
                            + u8::from(write.set_poll_closed)
                            + u8::from(write.append_recurring_task);
                        if special_flags > 1 {
                            return Err(refused(
                                "a block write can use at most one special mode".into(),
                            ));
                        }
                        if write.append_recurring_task {
                            if block_type != "recurring" {
                                return Err(refused(format!(
                                    "'{block}' is not a recurring tasks block of this page"
                                )));
                            }
                            let Some(val) = &write.value else {
                                return Err(refused(
                                    "adding a recurring task needs a title or task object".into(),
                                ));
                            };
                            let normalized = planrs_automation::validate_recurring_task_append(val)
                                .map_err(refused)?;
                            let Value::Object(mut task_obj) = normalized else {
                                return Err(refused("invalid recurring task payload".into()));
                            };
                            let task_id = self.next_entry_id(&txn, now, &mut allocated_entries)?;
                            let mut seed: u32 = 0x811c_9dc5;
                            for byte in task_id.as_bytes() {
                                seed ^= u32::from(*byte);
                                seed = seed.wrapping_mul(0x0100_0193);
                            }
                            let rotation_seed = if seed == 0 { 1 } else { seed };
                            let created_at = planrs_automation::format_utc_millis(now);
                            task_obj.insert("id".to_owned(), Value::String(task_id));
                            task_obj.insert(
                                "type".to_owned(),
                                Value::String("recurring_task".to_owned()),
                            );
                            task_obj.insert("rotationSeed".to_owned(), Value::from(rotation_seed));
                            task_obj.insert("createdAt".to_owned(), Value::String(created_at));
                            let block_write = Self::stored_page_block(&Value::Object(task_obj))?;
                            planned.push(Planned::AppendRecurringTask {
                                parent: block.clone(),
                                block: block_write,
                            });
                            continue;
                        }
                        if write.append_comment {
                            if block_type != "comments" {
                                return Err(refused(format!(
                                    "'{block}' is not a comments section of this page"
                                )));
                            }
                            let Some(raw_author) = self.automation_actor.as_deref() else {
                                return Err(refused(
                                    "posting a comment requires a signed-in author".into(),
                                ));
                            };
                            let Some(author) = planrs_automation::normalize_uuid(raw_author) else {
                                return Err(refused(
                                    "posting a comment requires a valid author user id".into(),
                                ));
                            };
                            let Some(val) = &write.value else {
                                return Err(refused(
                                    "a comment write needs text or { body, reply_to }".into(),
                                ));
                            };
                            let (body, raw_reply_to) = parse_comment(val)?;
                            let section_comments =
                                comments_by_section.entry(block.clone()).or_insert_with(|| {
                                    let shown =
                                        cached_shown.get_or_insert_with(|| self.shown_blocks(&txn));
                                    let mut map = std::collections::HashMap::new();
                                    for (_, blk) in &shown.blocks {
                                        let Some(cid) = page_block_id(blk) else {
                                            continue;
                                        };
                                        if blk.get("type").and_then(Value::as_str)
                                            != Some("comment")
                                            || shown.parents.get(cid).map(String::as_str)
                                                != Some(block.as_str())
                                        {
                                            continue;
                                        }
                                        let parent_reply = self
                                            .fields
                                            .get(&txn, &field_key(cid, "replyTo"))
                                            .and_then(|out| match out {
                                                yrs::Out::Any(Any::String(s)) => {
                                                    let trimmed = s.trim();
                                                    (!trimmed.is_empty())
                                                        .then(|| trimmed.to_owned())
                                                }
                                                _ => None,
                                            });
                                        map.insert(cid.to_owned(), parent_reply);
                                    }
                                    map
                                });
                            let resolved_reply_to = if let Some(target_id) = raw_reply_to {
                                if !section_comments.contains_key(&target_id) {
                                    return Err(refused(
                                        "reply_to must reference a comment in this comments section"
                                            .into(),
                                    ));
                                }
                                let mut current = target_id;
                                let mut visited = std::collections::HashSet::new();
                                visited.insert(current.clone());
                                while let Some(Some(parent_id)) = section_comments.get(&current) {
                                    if !section_comments.contains_key(parent_id)
                                        || !visited.insert(parent_id.clone())
                                    {
                                        break;
                                    }
                                    current.clone_from(parent_id);
                                }
                                Some(current)
                            } else {
                                None
                            };
                            let comment_id =
                                self.next_entry_id(&txn, now, &mut allocated_entries)?;
                            let created_at = planrs_automation::format_poll_deadline_utc(now)
                                .ok_or_else(|| {
                                    refused("could not format comment timestamp".into())
                                })?;
                            let mentions = planrs_automation::extract_comment_mention_ids(&body);
                            let mut comment_obj = serde_json::Map::new();
                            comment_obj.insert("id".to_owned(), Value::String(comment_id.clone()));
                            comment_obj
                                .insert("type".to_owned(), Value::String("comment".to_owned()));
                            comment_obj.insert("author".to_owned(), Value::String(author.clone()));
                            comment_obj.insert("body".to_owned(), Value::String(body));
                            comment_obj.insert("createdAt".to_owned(), Value::String(created_at));
                            if let Some(ref root_id) = resolved_reply_to {
                                comment_obj
                                    .insert("replyTo".to_owned(), Value::String(root_id.clone()));
                            }
                            let block_write = Self::stored_page_block(&Value::Object(comment_obj))?;
                            section_comments.insert(comment_id, resolved_reply_to);
                            planned.push(Planned::AppendComment {
                                parent: block.clone(),
                                block: block_write,
                                author,
                                mentions,
                            });
                            continue;
                        }
                        if write.set_poll_closed || (block_type == "poll" && name == "closed") {
                            if block_type != "poll" {
                                return Err(refused(format!(
                                    "'{block}' is not a poll of this page"
                                )));
                            }
                            if !name.is_empty() && name != "closed" {
                                return Err(refused(format!(
                                    "'{name}' is not a writable field of a poll"
                                )));
                            }
                            let Some(Value::Bool(closed)) = &write.value else {
                                return Err(refused(
                                    "a poll's 'closed' must be true or false".into(),
                                ));
                            };
                            let record = match poll_records.entry(block.clone()) {
                                std::collections::hash_map::Entry::Occupied(entry) => {
                                    entry.into_mut()
                                }
                                std::collections::hash_map::Entry::Vacant(entry) => {
                                    let Some(yrs::Out::Any(stored)) =
                                        self.page_blocks.get(&txn, block)
                                    else {
                                        return Err(refused(format!(
                                            "'{block}' is a poll the page no longer shows"
                                        )));
                                    };
                                    let Value::Object(obj) = any_to_json(stored)? else {
                                        return Err(refused(format!(
                                            "'{block}' is not a valid poll record"
                                        )));
                                    };
                                    entry.insert(obj)
                                }
                            };
                            let poll_val = record
                                .entry("poll".to_owned())
                                .or_insert_with(|| Value::Object(serde_json::Map::new()));
                            if !poll_val.is_object() {
                                *poll_val = Value::Object(serde_json::Map::new());
                            }
                            let Some(poll_map) = poll_val.as_object_mut() else {
                                return Err(refused(format!(
                                    "'{block}' is not a valid poll record"
                                )));
                            };
                            let was_closed = poll_map
                                .get("closed")
                                .and_then(Value::as_bool)
                                .unwrap_or(false);
                            if was_closed == *closed {
                                planned.push(Planned::Unchanged);
                                continue;
                            }
                            if *closed {
                                poll_map.insert("closed".to_owned(), Value::Bool(true));
                            } else {
                                poll_map.remove("closed");
                            }
                            let any_record = json_to_any(&Value::Object(record.clone()))?;
                            check_js_integers(&any_record, "a page block")?;
                            planned.push(Planned::PollClosed {
                                block: block.clone(),
                                record: any_record,
                            });
                            continue;
                        }
                        if write.append_entry {
                            if block_type != "checklist" {
                                return Err(refused(format!(
                                    "'{block}' is not a checklist of this page"
                                )));
                            }
                            let Some(val) = &write.value else {
                                return Err(refused(
                                    "a checklist entry write needs an object ({ label, checked })"
                                        .into(),
                                ));
                            };
                            let (label, checked) = parse_entry(val)?;
                            let rich_label = automation_rich_label(&label)?;
                            let entry_id = self.next_entry_id(&txn, now, &mut allocated_entries)?;
                            let entry_json = serde_json::json!({
                                "id": entry_id,
                                "type": "entry",
                                "checked": checked,
                                "label": if rich_label.is_some() { "" } else { label.as_str() },
                                "indent": 0,
                            });
                            let mut block_write = Self::stored_page_block(&entry_json)?;
                            if let Some(parsed) = rich_label {
                                block_write.label = Some(parsed);
                            }
                            if let Some(entries) = checklist_entries.get_mut(block.as_str()) {
                                entries.push(entry_id.clone());
                            }
                            mutated_entry_labels.insert(entry_id);
                            planned.push(Planned::AppendEntry {
                                parent: block.clone(),
                                block: block_write,
                            });
                            continue;
                        }
                        if write.replace_checklist {
                            if block_type != "checklist" {
                                return Err(refused(format!(
                                    "'{block}' is not a checklist of this page"
                                )));
                            }
                            let raw_items: &[Value] = match &write.value {
                                Some(Value::Array(items)) => items.as_slice(),
                                None | Some(Value::Null) => &[],
                                _ => {
                                    return Err(refused(
                                        "a checklist replacement needs a list of entries ({ label, checked })"
                                            .into(),
                                    ));
                                }
                            };
                            if raw_items.len() > planrs_automation::MAX_MEMBERS {
                                return Err(refused(format!(
                                    "a checklist cannot hold more than {} entries",
                                    planrs_automation::MAX_MEMBERS
                                )));
                            }
                            let mut parsed = Vec::with_capacity(raw_items.len());
                            for item in raw_items {
                                parsed.push(parse_entry(item)?);
                            }
                            let existing =
                                checklist_entries.entry(block.clone()).or_insert_with(|| {
                                    let shown =
                                        cached_shown.get_or_insert_with(|| self.shown_blocks(&txn));
                                    shown
                                        .blocks
                                        .iter()
                                        .filter_map(|(_, blk)| {
                                            let id = page_block_id(blk)?;
                                            let kind = blk.get("type").and_then(Value::as_str)?;
                                            (kind == "entry"
                                                && shown.parents.get(id).map(String::as_str)
                                                    == Some(block.as_str()))
                                            .then(|| id.to_owned())
                                        })
                                        .collect()
                                });
                            let keep = existing.len().min(parsed.len());
                            let mut updates = Vec::with_capacity(keep);
                            let mut next_ids = Vec::with_capacity(parsed.len());
                            for (existing_id, (label, checked)) in
                                existing.iter().zip(parsed.iter())
                            {
                                let label_write = if mutated_entry_labels.contains(existing_id)
                                    || !Self::planned_label_unchanged(&txn, existing_id, label)?
                                {
                                    Some(automation_parsed_label(label)?)
                                } else {
                                    None
                                };
                                if label_write.is_some() {
                                    mutated_entry_labels.insert(existing_id.clone());
                                }
                                updates.push(EntryUpdate {
                                    id: existing_id.clone(),
                                    checked: *checked,
                                    label: label_write,
                                });
                                next_ids.push(existing_id.clone());
                            }
                            let mut appends = Vec::with_capacity(parsed.len().saturating_sub(keep));
                            for (label, checked) in parsed.iter().skip(keep) {
                                let rich_label = automation_rich_label(label)?;
                                let entry_id =
                                    self.next_entry_id(&txn, now, &mut allocated_entries)?;
                                let entry_json = serde_json::json!({
                                    "id": entry_id,
                                    "type": "entry",
                                    "checked": checked,
                                    "label": if rich_label.is_some() { "" } else { label.as_str() },
                                    "indent": 0,
                                });
                                let mut block_write = Self::stored_page_block(&entry_json)?;
                                if let Some(parsed_rich) = rich_label {
                                    block_write.label = Some(parsed_rich);
                                }
                                mutated_entry_labels.insert(entry_id.clone());
                                next_ids.push(entry_id);
                                appends.push(block_write);
                            }
                            let removals: Vec<String> =
                                existing.iter().skip(keep).cloned().collect();
                            *existing = next_ids;
                            planned.push(Planned::ReplaceChecklist {
                                parent: block.clone(),
                                updates,
                                appends,
                                removals,
                            });
                            continue;
                        }
                        if write.replace_table {
                            if block_type != "table" {
                                return Err(refused(format!(
                                    "'{block}' is not a table of this page"
                                )));
                            }
                            let raw_items: &[Value] = match &write.value {
                                Some(Value::Array(items)) => items.as_slice(),
                                None | Some(Value::Null) => &[],
                                _ => {
                                    return Err(refused(
                                        "a table replacement needs a list of row objects".into(),
                                    ));
                                }
                            };
                            if raw_items.len() > planrs_automation::MAX_MEMBERS {
                                return Err(refused(format!(
                                    "a table cannot hold more than {} rows",
                                    planrs_automation::MAX_MEMBERS
                                )));
                            }
                            let (_, table_columns) = row_tables.get_or_insert_with(|| {
                                let ids: std::collections::HashSet<&str> =
                                    shown_types.keys().map(String::as_str).collect();
                                let parents = self.shown_block_parents(&txn, &ids);
                                let mut columns: std::collections::HashMap<
                                    String,
                                    std::collections::HashSet<String>,
                                > = std::collections::HashMap::new();
                                for (child, parent) in &parents {
                                    if shown_types.get(child.as_str()).map(String::as_str)
                                        == Some("column")
                                        && shown_types.get(parent.as_str()).map(String::as_str)
                                            == Some("table")
                                    {
                                        columns
                                            .entry(parent.clone())
                                            .or_default()
                                            .insert(child.clone());
                                    }
                                }
                                (parents, columns)
                            });
                            let known_cols: std::collections::HashSet<String> = table_columns
                                .get(block.as_str())
                                .cloned()
                                .unwrap_or_default();
                            let mut parsed_rows: Vec<ParsedTableRow> =
                                Vec::with_capacity(raw_items.len());
                            for item in raw_items {
                                let Value::Object(map) = item else {
                                    return Err(refused(
                                        "a table replacement row must be an object".into(),
                                    ));
                                };
                                let mut row_cells: ParsedTableRow = known_cols
                                    .iter()
                                    .map(|col| (col.clone(), (None, None)))
                                    .collect();
                                for (col_key, cell_val) in map {
                                    if !known_cols.contains(col_key.as_str()) {
                                        return Err(refused(format!(
                                            "'{col_key}' is no column of this table"
                                        )));
                                    }
                                    let (field, encoded) = field_write(col_key, cell_val)?;
                                    let raw_json = encoded.is_some().then(|| cell_val.clone());
                                    row_cells.insert(field, (raw_json, encoded));
                                }
                                parsed_rows.push(row_cells);
                            }
                            let existing = table_rows.entry(block.clone()).or_insert_with(|| {
                                let shown =
                                    cached_shown.get_or_insert_with(|| self.shown_blocks(&txn));
                                shown
                                    .blocks
                                    .iter()
                                    .filter_map(|(_, blk)| {
                                        let id = page_block_id(blk)?;
                                        let kind = blk.get("type").and_then(Value::as_str)?;
                                        (kind == "row"
                                            && shown.parents.get(id).map(String::as_str)
                                                == Some(block.as_str()))
                                        .then(|| id.to_owned())
                                    })
                                    .collect()
                            });
                            let keep = existing.len().min(parsed_rows.len());
                            let mut updates = Vec::with_capacity(keep);
                            let mut next_ids = Vec::with_capacity(parsed_rows.len());
                            for (existing_id, row_cells) in existing.iter().zip(parsed_rows.iter())
                            {
                                updates.push(TableRowUpdate {
                                    id: existing_id.clone(),
                                    cells: row_cells
                                        .iter()
                                        .map(|(k, (_, any_val))| (k.clone(), any_val.clone()))
                                        .collect(),
                                });
                                next_ids.push(existing_id.clone());
                            }
                            let mut appends =
                                Vec::with_capacity(parsed_rows.len().saturating_sub(keep));
                            for row_cells in parsed_rows.iter().skip(keep) {
                                let row_id =
                                    self.next_entry_id(&txn, now, &mut allocated_entries)?;
                                let mut obj = serde_json::Map::new();
                                obj.insert("id".to_owned(), Value::String(row_id.clone()));
                                obj.insert("type".to_owned(), Value::String("row".to_owned()));
                                for (col_key, (raw_json, _)) in row_cells {
                                    if let Some(json_val) = raw_json {
                                        obj.insert(col_key.clone(), json_val.clone());
                                    }
                                }
                                let block_write = Self::stored_page_block(&Value::Object(obj))?;
                                next_ids.push(row_id);
                                appends.push(block_write);
                            }
                            let removals: Vec<String> =
                                existing.iter().skip(keep).cloned().collect();
                            *existing = next_ids;
                            planned.push(Planned::ReplaceTable {
                                parent: block.clone(),
                                updates,
                                appends,
                                removals,
                            });
                            continue;
                        }
                        if block_type == "row" {
                            let (parents, table_columns) = row_tables.get_or_insert_with(|| {
                                let ids: std::collections::HashSet<&str> =
                                    shown_types.keys().map(String::as_str).collect();
                                let parents = self.shown_block_parents(&txn, &ids);
                                let mut columns: std::collections::HashMap<
                                    String,
                                    std::collections::HashSet<String>,
                                > = std::collections::HashMap::new();
                                for (child, parent) in &parents {
                                    if shown_types.get(child.as_str()).map(String::as_str)
                                        == Some("column")
                                        && shown_types.get(parent.as_str()).map(String::as_str)
                                            == Some("table")
                                    {
                                        columns
                                            .entry(parent.clone())
                                            .or_default()
                                            .insert(child.clone());
                                    }
                                }
                                (parents, columns)
                            });
                            let Some(table_id) = parents.get(block.as_str()).filter(|parent| {
                                shown_types.get(parent.as_str()).map(String::as_str)
                                    == Some("table")
                            }) else {
                                return Err(refused(format!(
                                    "'{name}' is a field of a row not in a table of this page"
                                )));
                            };
                            let has_column = table_columns
                                .get(table_id.as_str())
                                .is_some_and(|columns| columns.contains(name));
                            if !has_column {
                                return Err(refused(format!(
                                    "'{name}' is no column of this row's table"
                                )));
                            }
                            match &write.value {
                                None => {
                                    planned.push(Planned::RemoveField(field_key(block, name)));
                                }
                                Some(value) => match field_write(name, value)? {
                                    (field, Some(any)) => {
                                        planned.push(Planned::Field(field_key(block, &field), any));
                                    }
                                    (field, None) => {
                                        planned
                                            .push(Planned::RemoveField(field_key(block, &field)));
                                    }
                                },
                            }
                            continue;
                        }
                        if block_type == "comment" {
                            if name != "resolved" {
                                return Err(refused(format!(
                                    "'{name}' is not a writable field of a comment"
                                )));
                            }
                            let Some(Value::Bool(resolved)) = &write.value else {
                                return Err(refused(
                                    "a comment's 'resolved' must be true or false".into(),
                                ));
                            };
                            let key = field_key(block, "resolved");
                            if *resolved {
                                planned.push(Planned::Field(key, Any::Bool(true)));
                            } else {
                                planned.push(Planned::RemoveField(key));
                            }
                            continue;
                        }
                        if block_type == "poll" {
                            return Err(refused(format!(
                                "'{name}' is not a writable field of a poll"
                            )));
                        }
                        if block_type == "recurring_task" {
                            let Some(value) = &write.value else {
                                return Err(refused(format!(
                                    "'{name}' is a field of a recurring task, which is set, never removed"
                                )));
                            };
                            let (crdt_key, normalized) =
                                planrs_automation::validate_recurring_task_field_write(
                                    name, value, None, false,
                                )
                                .map_err(refused)?;
                            let any_val = json_to_any(&normalized)?;
                            check_js_integers(&any_val, &format!("field '{crdt_key}'"))?;
                            planned.push(Planned::Field(field_key(block, crdt_key), any_val));
                            continue;
                        }
                        let Some(value) = &write.value else {
                            return Err(refused(format!(
                                "'{name}' is a field of a block, which is set, never removed"
                            )));
                        };
                        if block_type == "entry"
                            && name == LABEL_FIELD
                            && let Value::String(text) = value
                        {
                            if Self::planned_label_unchanged(&txn, block, text)? {
                                planned.push(Planned::Unchanged);
                            } else {
                                planned.push(Planned::Label(
                                    block.clone(),
                                    automation_parsed_label(text)?,
                                ));
                            }
                            continue;
                        }
                        let Some(kind) = field_kind(block_type, name) else {
                            return Err(CrdtError::InvalidSnapshot(format!(
                                "'{name}' is no field of a block of type '{block_type}'"
                            )));
                        };
                        if !kind.accepts(value) {
                            return Err(CrdtError::InvalidSnapshot(format!(
                                "the field '{name}' of a block of type '{block_type}' must be {}",
                                kind.name()
                            )));
                        }
                        let (field, Some(value)) = field_write(name, value)? else {
                            return Err(refused(format!(
                                "'{name}' is a field of a block, which is set, never removed"
                            )));
                        };
                        planned.push(Planned::Field(field_key(block, &field), value));
                    }
                    (None, None) => {
                        if write.append_entry
                            || write.replace_checklist
                            || write.replace_table
                            || write.append_comment
                            || write.set_poll_closed
                            || write.append_recurring_task
                        {
                            return Err(refused("a block write needs a target block".into()));
                        }
                        let name = if by_id {
                            trim_property_name(&write.property)
                        } else {
                            name
                        };
                        if name.is_empty() {
                            return Err(CrdtError::EmptyName("property name"));
                        }
                        if STRUCTURAL_PROPERTY_KEYS.contains(&name) {
                            return Err(CrdtError::StructuralProperty(name.to_string()));
                        }
                        let value = write.value.as_ref().map(json_to_any).transpose()?;
                        if let Some(value) = &value {
                            check_js_integers(value, &format!("property '{name}'"))?;
                        }
                        if by_id && !PAGE_KEYS_BY_NAME.contains(&name) {
                            let write =
                                self.plan_write_by_id(&txn, name, value.is_none(), &mut run, now)?;
                            planned.push(Planned::ById(write, value));
                        } else {
                            planned.push(Planned::Property(name, value));
                        }
                    }
                }
            }
        }
        self.absorb_local_changes();
        let guarded = planned.iter().any(|planned| {
            matches!(
                planned,
                Planned::Label(..)
                    | Planned::AppendEntry { .. }
                    | Planned::AppendComment { .. }
                    | Planned::AppendRecurringTask { .. }
                    | Planned::ReplaceChecklist { .. }
                    | Planned::ReplaceTable { .. }
            )
        });
        let write = |txn: &mut yrs::TransactionMut<'_>| {
            let mut changed = Vec::new();
            let mut wrote_property = false;
            for (index, planned) in planned.into_iter().enumerate() {
                let is_property_write =
                    matches!(planned, Planned::Property(..) | Planned::ById(..));
                let wrote = match planned {
                    Planned::Property(name, Some(value)) => {
                        self.properties.try_update(txn, name, value)
                    }
                    Planned::Property(name, None) => self.properties.remove(txn, name).is_some(),
                    Planned::ById(write, value) => self.write_by_id(txn, write, value),
                    Planned::Field(key, value) => self.fields.try_update(txn, key, value),
                    Planned::RemoveField(key) => self.fields.remove(txn, &key).is_some(),
                    Planned::Label(block, label) => {
                        write_label(txn, &block, &label)?;
                        true
                    }
                    Planned::AppendEntry { parent, block }
                    | Planned::AppendRecurringTask { parent, block } => {
                        let id = block.id.clone();
                        self.write_parent(txn, &id, Some(&parent));
                        self.write_block(txn, block, None)?;
                        true
                    }
                    Planned::ReplaceChecklist {
                        parent,
                        updates,
                        appends,
                        removals,
                    } => {
                        let mut any = false;
                        for update in updates {
                            if self.fields.try_update(
                                txn,
                                field_key(&update.id, "checked"),
                                Any::Bool(update.checked),
                            ) {
                                any = true;
                            }
                            if let Some(label) = update.label {
                                write_label(txn, &update.id, &label)?;
                                self.fields.remove(txn, &field_key(&update.id, LABEL_FIELD));
                                any = true;
                            }
                        }
                        for block in appends {
                            let id = block.id.clone();
                            self.write_parent(txn, &id, Some(&parent));
                            self.write_block(txn, block, None)?;
                            any = true;
                        }
                        if !removals.is_empty() && self.remove_in(txn, &removals) > 0 {
                            any = true;
                        }
                        any
                    }
                    Planned::ReplaceTable {
                        parent,
                        updates,
                        appends,
                        removals,
                    } => {
                        let mut any = false;
                        for update in updates {
                            for (col_key, value) in update.cells {
                                let key = field_key(&update.id, &col_key);
                                let changed = match value {
                                    Some(any_val) => self.fields.try_update(txn, key, any_val),
                                    None => self.fields.remove(txn, &key).is_some(),
                                };
                                if changed {
                                    any = true;
                                }
                            }
                        }
                        for block in appends {
                            let id = block.id.clone();
                            self.write_parent(txn, &id, Some(&parent));
                            self.write_block(txn, block, None)?;
                            any = true;
                        }
                        if !removals.is_empty() && self.remove_in(txn, &removals) > 0 {
                            any = true;
                        }
                        any
                    }
                    Planned::AppendComment {
                        parent,
                        block,
                        author,
                        mentions,
                    } => {
                        let id = block.id.clone();
                        self.write_parent(txn, &id, Some(&parent));
                        self.write_block(txn, block, None)?;
                        let registered = matches!(
                            self.commenters.get(txn, &author),
                            Some(yrs::Out::Any(Any::Bool(true)))
                        );
                        if !registered
                            && (self.commenters.len(txn) as usize) < crate::MAX_REFERENCES
                        {
                            self.commenters
                                .insert(txn, author.as_str(), Any::Bool(true));
                        }
                        for mention_id in mentions {
                            let seen = matches!(
                                self.mentions.get(txn, &mention_id),
                                Some(yrs::Out::Any(Any::Bool(true)))
                            );
                            if !seen && (self.mentions.len(txn) as usize) < crate::MAX_REFERENCES {
                                self.mentions
                                    .insert(txn, mention_id.as_str(), Any::Bool(true));
                            }
                        }
                        true
                    }
                    Planned::PollClosed { block, record } => {
                        self.page_blocks.try_update(txn, block, record)
                    }
                    Planned::Unchanged => false,
                };
                if wrote {
                    if is_property_write {
                        wrote_property = true;
                    }
                    changed.push(index);
                }
            }
            if wrote_property {
                self.stamp_current_property_schema(txn);
            }
            Ok::<_, rich_text_bridge::WriteError>(changed)
        };
        let changed = if guarded {
            let backup = self.write_backup();
            let mut txn = std::mem::ManuallyDrop::new(self.doc.transact_mut());
            let written =
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| write(&mut txn)));
            if let Ok(Ok(changed)) = written {
                drop(std::mem::ManuallyDrop::into_inner(txn));
                changed
            } else {
                std::mem::forget(std::mem::ManuallyDrop::into_inner(txn));
                self.discard_failed_write(backup);
                return Err(refused("an entry's label could not be written".to_owned()));
            }
        } else {
            let mut txn = self.doc.transact_mut();
            write(&mut txn).map_err(|_| refused("an entry's label could not be written".into()))?
        };
        self.forget_tracked();
        Ok(changed)
    }
    fn planned_label_unchanged<T: ReadTxn>(
        txn: &T,
        block: &str,
        text: &str,
    ) -> Result<bool, CrdtError> {
        if let Some(planrs_richtext::Parsed::RichText(tree)) = automation_rich_label(text)? {
            let expected = planrs_richtext::serialize(&tree);
            return Ok(label_xml(txn, block).as_deref() == Some(expected.as_str()));
        }
        let shown = match label_element(txn, block) {
            Some(label) => match label_doc(txn, &label) {
                Some(doc) => rich_text_bridge::read(
                    txn,
                    &rich_text_bridge::Unit::element(&doc),
                    planrs_richtext::Embeds::Refuse,
                )
                .map(|nodes| planrs_richtext::plain_text(&nodes))
                .map_err(|_| {
                    CrdtError::InvalidAutomation(format!(
                        "the label of '{block}' holds what the format does not list"
                    ))
                })?,
                None => String::new(),
            },
            None => return Ok(false),
        };
        Ok(shown == text)
    }
}
fn is_mention_only_nodes(nodes: &[planrs_richtext::Node], saw_mention: &mut bool) -> bool {
    for node in nodes {
        match node {
            planrs_richtext::Node::Text(text) => {
                if text.runs.iter().any(|run| !run.marks.is_empty()) {
                    return false;
                }
            }
            planrs_richtext::Node::Element(element) => match element.name.as_str() {
                "p" => {
                    if !element.attrs.is_empty()
                        || !is_mention_only_nodes(&element.children, saw_mention)
                    {
                        return false;
                    }
                }
                "br" => {
                    if !element.attrs.is_empty() || !element.children.is_empty() {
                        return false;
                    }
                }
                "mention" => {
                    let Some(user) = element.attrs.get("user").and_then(Value::as_str) else {
                        return false;
                    };
                    if !element.children.is_empty()
                        || planrs_automation::normalize_uuid(user).as_deref() != Some(user)
                    {
                        return false;
                    }
                    if element
                        .attrs
                        .keys()
                        .any(|key| key != "user" && key != "label")
                    {
                        return false;
                    }
                    *saw_mention = true;
                }
                _ => return false,
            },
        }
    }
    true
}
fn automation_rich_label(text: &str) -> Result<Option<planrs_richtext::Parsed>, CrdtError> {
    if !text.starts_with("<rich-text ") {
        return Ok(None);
    }
    let parsed = parsed_label(text)?;
    let planrs_richtext::Parsed::RichText(tree) = parsed else {
        return Ok(None);
    };
    let mut saw_mention = false;
    if is_mention_only_nodes(&tree, &mut saw_mention) && saw_mention {
        Ok(Some(planrs_richtext::Parsed::RichText(tree)))
    } else {
        Ok(None)
    }
}
fn automation_parsed_label(text: &str) -> Result<planrs_richtext::Parsed, CrdtError> {
    Ok(automation_rich_label(text)?
        .unwrap_or_else(|| planrs_richtext::Parsed::Literal(text.to_owned())))
}
fn attribute_crdt_write_timing(
    steps: &mut Vec<planrs_automation::TraceStep>,
    base_duration_us: u64,
    write_us: u64,
    truncated: &mut bool,
    changed: &[String],
) -> u64 {
    use planrs_automation::{
        MAX_JS_SAFE_UINT, MAX_TRACE_ARRAY_ITEMS, MAX_TRACE_STEPS, TraceStep, TraceStepKind,
        TraceStepStatus,
    };

    if write_us == 0 {
        return base_duration_us;
    }
    let total_us = base_duration_us
        .saturating_add(write_us)
        .min(MAX_JS_SAFE_UINT);
    let is_write_kind = |kind: TraceStepKind| {
        matches!(
            kind,
            TraceStepKind::Set
                | TraceStepKind::Append
                | TraceStepKind::ForEach
                | TraceStepKind::Write
        )
    };
    let write_count = steps.iter().filter(|s| is_write_kind(s.kind)).count();
    let can_absorb = write_count == 1
        && steps.last().is_some_and(|last| {
            is_write_kind(last.kind)
                && last.status == TraceStepStatus::Ok
                && last.started_offset_us.saturating_add(last.duration_us) == base_duration_us
        });
    if can_absorb {
        let last_start = if let Some(last) = steps.last_mut() {
            let start = last.started_offset_us;
            last.duration_us = total_us.saturating_sub(start);
            Some(start)
        } else {
            None
        };
        if let Some(last_start) = last_start {
            for step in steps.iter_mut() {
                if step.kind == TraceStepKind::Invoke
                    && step.started_offset_us <= last_start
                    && step.started_offset_us.saturating_add(step.duration_us) == base_duration_us
                {
                    step.duration_us = total_us.saturating_sub(step.started_offset_us);
                }
            }
        }
        return total_us;
    }
    if steps.len() < MAX_TRACE_STEPS {
        let idx = u32::try_from(steps.len()).unwrap_or(u32::MAX);
        let output = (!changed.is_empty()).then(|| {
            Value::Array(
                changed
                    .iter()
                    .take(MAX_TRACE_ARRAY_ITEMS)
                    .cloned()
                    .map(Value::String)
                    .collect(),
            )
        });
        let started_offset_us = base_duration_us.min(MAX_JS_SAFE_UINT);
        steps.push(TraceStep {
            index: idx,
            node_id: None,
            kind: TraceStepKind::Write,
            label: "Apply writes".to_owned(),
            status: TraceStepStatus::Ok,
            branch: None,
            started_offset_us,
            duration_us: total_us.saturating_sub(started_offset_us),
            input: None,
            output,
            error: None,
        });
    } else {
        *truncated = true;
    }
    total_us
}
fn push_apply_writes_error(
    steps: &mut Vec<planrs_automation::TraceStep>,
    base_duration_us: u64,
    write_us: u64,
    truncated: &mut bool,
    msg: &str,
) -> u64 {
    use planrs_automation::{
        MAX_JS_SAFE_UINT, MAX_TRACE_ERROR_BYTES, MAX_TRACE_STEPS, TraceStep, TraceStepKind,
        TraceStepStatus, truncate_utf8,
    };

    let total_us = base_duration_us
        .saturating_add(write_us)
        .min(MAX_JS_SAFE_UINT);
    let (bounded_error, err_trunc) = truncate_utf8(msg, MAX_TRACE_ERROR_BYTES);
    *truncated |= err_trunc;
    let started_offset_us = base_duration_us.min(MAX_JS_SAFE_UINT);
    let step = TraceStep {
        index: u32::try_from(steps.len()).unwrap_or(u32::MAX),
        node_id: None,
        kind: TraceStepKind::Write,
        label: "Apply writes".to_owned(),
        status: TraceStepStatus::Error,
        branch: None,
        started_offset_us,
        duration_us: total_us.saturating_sub(started_offset_us),
        input: None,
        output: None,
        error: Some(bounded_error),
    };
    if steps.len() < MAX_TRACE_STEPS {
        steps.push(step);
    } else {
        *truncated = true;
        let last_idx = steps.len().saturating_sub(1);
        if let Some(slot) = steps.get_mut(last_idx) {
            *slot = TraceStep {
                index: u32::try_from(last_idx).unwrap_or(u32::MAX),
                ..step
            };
        }
    }
    total_us
}
