//! Document automations, local-change tracking, and automation execution.

use std::collections::{BTreeMap, BTreeSet};

use serde::Serialize;
use serde_json::Value;
use yrs::types::EntryChange;
use yrs::{Any, Array, Map, ReadTxn, Transact};

use crate::blocks::{
    BlockWrite, ShownBlocks, automation_field_value, field_key, field_kind, field_write,
    keep_changed_labels, page_block_id, split_field_key,
};
use crate::labels::{LABEL_FIELD, label_doc, label_element, root_labels, write_label_plain};
use crate::shape::{PAGE_KEYS_BY_NAME, STRUCTURAL_PROPERTY_KEYS};
use crate::{
    CrdtDocument, CrdtError, any_to_json, check_js_integers, json_to_any, lock, property_ids,
    rich_text_bridge, trim_property_name,
};

/// A document's automations (DR-0062): an automation's id to its
/// definition, a plain value. Whoever may write the document may write
/// them; the device that changes a watched property runs the automations
/// that watch it, and the server runs scheduled ones.
pub const AUTOMATIONS_ROOT: &str = "map:automations";

/// How many automations a document holds: every change a device makes to a
/// watched property reads them all.
pub const MAX_AUTOMATIONS: usize = 64;

/// One run of an automation, as the core reports it (FR-AUTO-015).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AutomationRun {
    /// The automation's id.
    pub automation: String,
    /// Its name when it ran.
    pub name: String,
    /// What it came to.
    #[serde(flatten)]
    pub result: AutomationResult,
}

/// What a run of an automation came to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "result", rename_all = "snake_case")]
pub enum AutomationResult {
    /// Every condition held; it wrote these properties (none when each
    /// already held what it writes). `made`: the plugin commands made for
    /// it (FR-AUTO-138).
    Ran {
        changed: Vec<String>,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        made: Vec<planrs_automation::plugins::PluginCall>,
    },
    /// The condition at this index did not hold; nothing was written.
    /// `made`: the plugin commands made for it in an earlier round, before
    /// the condition stopped holding (FR-AUTO-138).
    Skipped {
        condition: usize,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        made: Vec<planrs_automation::plugins::PluginCall>,
    },
    /// An automation stored with rules ran (DR-0071 decision 5,
    /// `FR-AUTO-202`): each matching rule's outcome, and the properties
    /// all of them wrote (none when each already held what it writes).
    Rules {
        rules: Vec<planrs_automation::RuleRun>,
        changed: Vec<String>,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        made: Vec<planrs_automation::plugins::PluginCall>,
    },
    /// It could not run; nothing was written.
    Failed { message: String },
    /// A scheduled run reached `call`, in `part`, with no answer for it,
    /// and wrote nothing: the server makes the call without holding the
    /// document and runs it again with every answer so far (DR-0073,
    /// FR-AUTO-135). Never the result of a run on a device.
    NeedsCall {
        call: planrs_automation::plugins::PluginCall,
        #[serde(flatten)]
        part: planrs_automation::Part,
    },
}

/// A block inside another, as a list of the page reads it (DR-0066): its
/// id and its type. A block that is no entry is no member of its list
/// (FR-AUTO-091); an entry's `page` is not read (FR-CHECK-092).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EntryBlock {
    pub id: String,
    #[serde(rename = "type")]
    pub block_type: String,
}

/// The entry blocks inside each shown block that holds any, in display
/// order (DR-0066).
pub(crate) type EntriesView = BTreeMap<String, Vec<EntryBlock>>;

/// What a device's own writes changed (DR-0066, FR-AUTO-087): each property
/// and each field of a block with its value before the first change (`None`:
/// there was none), and, for each block whose entries changed (an entry
/// added, removed, moved in or out, or reordered), the entries it held
/// before. What an update from elsewhere changed, and what
/// an automation wrote, is never here.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct LocalChanges {
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub properties: BTreeMap<String, Option<Value>>,
    /// By block, then field.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub fields: BTreeMap<String, BTreeMap<String, Option<Value>>>,
    /// Each entry whose label in [`crate::LABELS_ROOT`] changed, by the entry's
    /// id, with the plain text it showed before (`None`: it had no label
    /// there, and showed its field's). A change of an entry's `label` as a
    /// field's change is, told apart because it is plain text already
    /// (DR-0068 (h)).
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub labels: BTreeMap<String, Option<String>>,
    /// By the block the entries lie inside.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub inside: BTreeMap<String, Vec<EntryBlock>>,
    /// Block records in `map:blocks` changed locally, keyed by block id with
    /// the JSON value before the first change (`None` when newly inserted;
    /// `DR-0102`, `FR-AUTO-305`).
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub blocks: BTreeMap<String, Option<Value>>,
    /// The automations of the document these changes may fire that the core
    /// left to the device: they use another document (FR-AUTO-044).
    #[serde(skip_serializing_if = "BTreeSet::is_empty")]
    pub automations: BTreeSet<String>,
}

impl LocalChanges {
    /// Whether no value and no block's entries changed.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.properties.is_empty()
            && self.fields.is_empty()
            && self.labels.is_empty()
            && self.inside.is_empty()
            && self.blocks.is_empty()
    }

    /// Adds `later`, keeping for each value, and each block's entries, what
    /// it was before the first change.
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

    /// Whether these changes reach the value `slot` names: a property of
    /// the document or a field of one of its blocks.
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

/// What the transactions since it was last read changed (DR-0066), as the
/// document's observers saw each: a property's and a block's field's first
/// value before, and whether a block was added, removed, changed, or moved.
#[derive(Debug, Default)]
pub(crate) struct Tracked {
    /// By stored key: a name, or on a declared page an id, which only says
    /// the properties were touched (DR-0068 (l)).
    pub(crate) properties: BTreeMap<String, Option<Value>>,
    pub(crate) fields: BTreeMap<String, BTreeMap<String, Option<Value>>>,
    pub(crate) blocks: BTreeMap<String, Option<Value>>,
    pub(crate) moved: bool,
    /// Whether the names root changed: a rename, a create, or a removal
    /// (DR-0068 (l)).
    pub(crate) renamed: bool,
    /// Whether anything in [`LABELS_ROOT`] changed: what changed is read
    /// from its projection, the labels' plain text (DR-0068 (h)).
    pub(crate) labels: bool,
}

impl Tracked {
    /// Whether a property's value or name may have changed.
    fn touched_properties(&self) -> bool {
        self.renamed || !self.properties.is_empty()
    }
}

/// Each name whose value differs between two views of the properties by
/// name, with its value in `before` (`None`: it had none): a rename, a
/// removal, and a name moving to another property among them (DR-0068 (l)).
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

/// The value a map entry held before a change, as JSON; `None` when it
/// was added.
pub(crate) fn value_before(change: &EntryChange) -> Option<Value> {
    match change {
        EntryChange::Inserted(_) => None,
        EntryChange::Updated(old, _) | EntryChange::Removed(old) => match old {
            yrs::Out::Any(value) => any_to_json(value.clone()).ok(),
            _ => None,
        },
    }
}

/// Where the field a list names is in `entry` (DR-0066): a field of the
/// entry's block. An entry stored pointing at a page is the page's own
/// too (FR-CHECK-092).
fn entry_slot(slot: &planrs_automation::Slot, entry: &EntryBlock) -> planrs_automation::Slot {
    planrs_automation::Slot {
        name: slot.name.trim().to_owned(),
        document: None,
        block: Some(entry.id.clone()),
        path: Vec::new(),
        ..slot.clone()
    }
}

/// The members of `automation`'s lists of the page (DR-0066, `FR-AUTO-223`):
/// now, the entries (`"entry"` inside `"checklist"`) or rows (`"row"` inside
/// `"table"`, ignoring `"column"` blocks) `view` holds inside each list's
/// block (a view, or a block of another type, holds none: FR-AUTO-090), and
/// before the change, those `inside` says the block held, or those it holds
/// now.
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
            _ => ("checklist", "entry"),
        };
        let held = view
            .get(block)
            .filter(|_| block_types.get(block).map(String::as_str) == Some(expected_parent))
            .map_or(&[][..], Vec::as_slice);
        let was = inside.get(block).map_or(held, Vec::as_slice);
        // Only entries (for checklists) or rows (for tables) are members,
        // never columns or other children (FR-AUTO-091, FR-AUTO-054, FR-AUTO-223).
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

/// Whether `changes` reach a value a trigger of `automation` watches,
/// `members` and `before` holding its lists of the page now and before:
/// for an automation the core leaves to the device (FR-AUTO-044).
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
                    members.get(name) != before.get(name)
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
        Trigger::BlockEvent { handle, event } => {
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
            } else {
                false
            }
        }
        Trigger::Schedule(_) | Trigger::Plugin { .. } | Trigger::PollDeadline { .. } => false,
    })
}

/// How a run's write is told (FR-AUTO-015, FR-AUTO-054, FR-AUTO-225): a
/// property by its name; a field of a block by the variable that names it,
/// or the list, the entry's or row's place, and the field, never by what it
/// holds.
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
                // A value derived from a rule's nodes has no label, and
                // its generated name is no name (DR-0074 decision 9).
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

/// Invokes `body` with a native monotonic microsecond clock on non-wasm32
/// targets, and `None` on `wasm32` (where `Instant::now()` panics; browser
/// callers pass a `performance.now()` clock via `run_automations_for_with_clock`).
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

/// What a run reads and the members of its lists, as they are and as they
/// were before the change that fired it.
struct RunInputs {
    stored: BTreeMap<planrs_automation::Location, Value>,
    previous: BTreeMap<planrs_automation::Location, Option<Value>>,
    members: planrs_automation::Members,
    before: planrs_automation::Members,
}

impl CrdtDocument {
    /// Takes in what the transactions since the last time changed as this
    /// copy's own (FR-AUTO-087): each value's first value before, and, on a
    /// copy that tells it, each block whose entries are not what they were,
    /// with those it held.
    pub(crate) fn absorb_local_changes(&mut self) {
        let tracked = std::mem::take(&mut *lock(&self.tracked));
        let touched = tracked.touched_properties();
        // A declared page's stored keys are ids: what changed by name is
        // read from its projection, before and now (DR-0068 (l)).
        let properties = match self.property_view.take() {
            Some(before) if touched => {
                // Unreadable now: the view stays, and nothing is told.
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
            // A declared copy keeps no view unless it records its own
            // edits, as the server's does not: it tells no property change.
            // A device's copy whose view could not be read takes it now.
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

    /// Forgets what the transactions since the last time changed: an update
    /// from elsewhere, or what an automation wrote, which runs nothing here
    /// (FR-AUTO-012, FR-AUTO-013). The entries each block holds are read
    /// again when blocks moved, so a later local write is compared to them.
    pub(crate) fn forget_tracked(&mut self) {
        let tracked = std::mem::take(&mut *lock(&self.tracked));
        if tracked.moved && self.entries_view.is_some() {
            self.entries_view = Some(self.read_entries_view());
        }
        if tracked.labels && self.label_view.is_some() {
            self.label_view = Some(root_labels(&self.doc.transact()));
        }
        // A view that cannot be read again stays as it was.
        if tracked.touched_properties()
            && self.property_view.is_some()
            && let Ok(view) = self.get_properties()
        {
            self.property_view = Some(view);
        }
    }

    /// What this copy's own writes changed since this was last asked
    /// (FR-AUTO-087): each property and field of a block with its value
    /// before, and each block whose entries changed with those it held. A
    /// value written back to what it was, and entries put back as they
    /// were, changed nothing (FR-AUTO-010).
    pub fn take_local_changes(&mut self) -> LocalChanges {
        self.absorb_local_changes();
        let mut changes = std::mem::take(&mut self.local_changes);
        self.prune_local_changes(&mut changes);
        changes
    }

    /// Drops from `changes` what the document holds again as it was.
    pub fn prune_local_changes(&self, changes: &mut LocalChanges) {
        // A declared page's properties are compared by name, with its
        // projection now (DR-0068 (l)).
        // Unreadable, they are left as they were told.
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

    /// The entry blocks inside each shown block that holds any, in display
    /// order (DR-0066): read from the order, the blocks, and where each
    /// lies, without reading a block whole.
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

    /// The document's automations, by id, as stored, in ascending order of
    /// id (DR-0062). Whether each can run is for [`planrs_automation`] to
    /// say.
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

    /// Writes an automation under its id; one that cannot run is refused
    /// with every problem found (FR-AUTO-007). Writing what it already is
    /// writes nothing.
    pub fn set_automation(&mut self, id: &str, value: &Value) -> Result<(), CrdtError> {
        self.set_automation_with(id, value, &planrs_automation::plugins::catalog())
    }

    /// [`Self::set_automation`], its plugin calls checked by `catalog`
    /// (FR-AUTO-130) rather than the catalog set last.
    pub fn set_automation_with(
        &mut self,
        id: &str,
        value: &Value,
        catalog: &planrs_automation::plugins::PluginCatalog,
    ) -> Result<(), CrdtError> {
        if id.trim().is_empty() {
            return Err(CrdtError::EmptyName("automation id"));
        }
        let automation = self
            .parse_automation(value)
            .map_err(CrdtError::InvalidAutomation)?;
        // Values named as the page names them, never by their ids (DR-0074
        // decision 9).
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
        // FR-AUTO-064: no automation of the page watches what another writes.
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
        check_js_integers(&value, &format!("automation '{id}'"))?;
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

    /// FR-AUTO-064: what keeps `automation`, stored under `id`, from sitting
    /// beside the document's other automations.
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

    /// Removes an automation and all of its stored trace entries in the same
    /// transaction (`FR-AUTO-285`). `false` when there was none by that id.
    pub fn remove_automation(&mut self, id: &str) -> bool {
        let mut txn = self.doc.transact_mut();
        let removed = self.automations.remove(&mut txn, id).is_some();
        if removed {
            self.remove_automation_traces_in_txn(&mut txn, id);
        }
        removed
    }

    /// Runs the automations that watch a value this copy's own writes
    /// changed since they last ran (FR-AUTO-010, FR-AUTO-087): each enabled
    /// automation, in ascending order of id, once however many of its
    /// watched values changed, reading the document as the ones before it
    /// left it. What they write runs no automation (FR-AUTO-013). `now` is
    /// milliseconds since the Unix epoch.
    pub fn run_triggered_automations(&mut self, now: i64) -> Vec<AutomationRun> {
        let mut changes = self.take_local_changes();
        self.run_automations_for(&mut changes, now)
    }

    /// Runs, inside the write, the automations of this document that
    /// `changes` fire and that use only this document (DR-0066): its
    /// properties, its blocks' fields, and its checklists. The others it may
    /// fire use another document and run beside the write, on the device
    /// (FR-AUTO-044): their ids are added to `changes.automations`.
    pub fn run_automations_for(
        &mut self,
        changes: &mut LocalChanges,
        now: i64,
    ) -> Vec<AutomationRun> {
        with_native_clock(|clock| self.run_automations_for_with_clock(changes, now, clock))
    }

    /// [`Self::run_automations_for`], timed by an injected monotonic
    /// microsecond `clock` (used by `planrs-wasm` with browser
    /// `performance.now()` so own-page runs record accurate execution traces
    /// atomically in the same CRDT update; `DR-0096`, `FR-AUTO-286`).
    pub fn run_automations_for_with_clock(
        &mut self,
        changes: &mut LocalChanges,
        now: i64,
        clock: Option<planrs_automation::TraceClock<'_>>,
    ) -> Vec<AutomationRun> {
        if changes.is_empty() || self.automations.len(&self.doc.transact()) == 0 {
            return Vec::new();
        }
        // What is tracked from here on is what the automations write.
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
            // Each reads the document as the ones before it left it.
            let Ok((stored, previous)) =
                self.automation_inputs(&automation, changes, [&members, &before], None)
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

    /// Runs one automation because its schedule came due (FR-AUTO-020): the
    /// server's run, over the page's properties and its own blocks
    /// (FR-AUTO-042). A list or an entry naming a block that is no
    /// checklist or entry of the page, a view among them, fails it, writing
    /// nothing (FR-AUTO-090). What it writes runs no other
    /// automation (FR-AUTO-013).
    ///
    /// Plugin calls are answered from `answers`, by the catalog set last
    /// ([`planrs_automation::plugins::catalog`]): a run that reaches one it
    /// has no answer for writes nothing and says which
    /// ([`AutomationResult::NeedsCall`], DR-0073). It holds nothing once it
    /// returns: the caller makes the call, then runs it again with the
    /// answer (FR-AUTO-135).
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

    /// [`Self::run_scheduled_automation`], plugins called by
    /// `plugins.catalog`.
    pub fn run_scheduled_automation_with(
        &mut self,
        id: &str,
        now: i64,
        plugins: planrs_automation::Answers<'_>,
    ) -> Result<AutomationRun, CrdtError> {
        self.run_scheduled_automation_with_actor(id, None, now, plugins)
    }

    /// [`Self::run_scheduled_automation_with`], attributing any posted
    /// comments to `actor_id` (`DR-0102`, `FR-AUTO-300`).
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
        // What this copy's own writes changed stays theirs.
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

    /// Evaluates active plugin trigger subscriptions for `automation` against
    /// this document's live properties and lists (`FR-PLUGIN-099`, `FR-AUTO-280`).
    #[must_use]
    pub fn plugin_trigger_subscriptions(
        &self,
        automation: &planrs_automation::Automation,
        catalog: &planrs_automation::plugins::PluginCatalog,
    ) -> Vec<planrs_automation::plugins::PluginTriggerSubscriptionKey> {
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
        ) else {
            return Vec::new();
        };
        planrs_automation::plugin_trigger_subscriptions(automation, &stored, &members, catalog)
    }

    /// Whether this document currently holds any enabled automation with
    /// parameterized plugin triggers whose inputs may depend on page values
    /// (`FR-AUTO-280`).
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

    /// Whether this document currently holds any enabled automation with
    /// `#Poll.deadline` triggers (`DR-0102`, `FR-AUTO-306`).
    #[must_use]
    pub fn has_poll_deadline_triggers(&self) -> bool {
        self.automations()
            .into_iter()
            .take(MAX_AUTOMATIONS)
            .any(|(_, def)| {
                self.parse_automation(&def).is_ok_and(|auto| {
                    auto.enabled
                        && auto
                            .when
                            .iter()
                            .any(|t| matches!(t, planrs_automation::Trigger::PollDeadline { .. }))
                })
            })
    }

    /// Reads the `poll` block `block_id`'s deadline source and `closed` flag
    /// from `map:blocks` (`DR-0102`, `FR-AUTO-306`). Returns `(None, false)`
    /// when `block_id` is not a shown `poll` block.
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

    /// Runs a server-only automation triggered when a poll block's deadline
    /// expires (`DR-0102`, `FR-AUTO-306`), attributing any posted comments to
    /// `actor_id`, verifying the live CRDT poll deadline still matches the
    /// claimed source (`expected_source`: `None` for a static deadline that
    /// must still be `<= now`, or `Some((source_doc_id, property))` for a
    /// linked `deadlineRef`), binding the typed poll payload, and supporting
    /// multi-round plugin calls.
    #[allow(clippy::too_many_arguments)]
    pub fn run_poll_deadline_automation_with(
        &mut self,
        id: &str,
        block_id: &str,
        deadline_iso: &str,
        expected_source: Option<(&str, &str)>,
        actor_id: Option<&str>,
        now: i64,
        plugins: planrs_automation::Answers<'_>,
    ) -> Result<AutomationRun, CrdtError> {
        let value = self
            .automations()
            .into_iter()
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
        let listens = automation.when.iter().any(|t| {
            matches!(
                t,
                planrs_automation::Trigger::PollDeadline { block, .. } if block == block_id
            )
        });
        if !listens {
            return Err(CrdtError::InvalidAutomation(format!(
                "automation '{id}' does not listen to poll deadline for '{block_id}'"
            )));
        }
        // DR-0102 (`FR-AUTO-306`): if the poll was removed, manually closed, or
        // had its deadline extended/cleared/repointed concurrently between
        // claim and execution, skip cleanly without writing.
        {
            let txn = self.doc.transact();
            if self.shown_block_type(&txn, block_id).as_deref() != Some("poll") {
                return Ok(AutomationRun {
                    automation: id.to_owned(),
                    name: automation.name,
                    result: AutomationResult::Skipped {
                        condition: 0,
                        made: Vec::new(),
                    },
                });
            }
        }
        let (live_source, closed) = self.poll_deadline_info(block_id);
        let live_deadline_override = if closed {
            None
        } else {
            match (&live_source, expected_source) {
                (planrs_automation::PollDeadlineSource::Static(ms), None) if *ms <= now => Some(
                    planrs_automation::format_poll_deadline_utc(*ms)
                        .unwrap_or_else(|| deadline_iso.to_owned()),
                ),
                (
                    planrs_automation::PollDeadlineSource::Ref {
                        document_id,
                        property,
                    },
                    Some((expected_doc, expected_prop)),
                ) if document_id == expected_doc && property == expected_prop => {
                    Some(deadline_iso.to_owned())
                }
                _ => None,
            }
        };
        let Some(effective_deadline_iso) = live_deadline_override else {
            return Ok(AutomationRun {
                automation: id.to_owned(),
                name: automation.name,
                result: AutomationResult::Skipped {
                    condition: 0,
                    made: Vec::new(),
                },
            });
        };
        self.absorb_local_changes();
        let shown_types = self.shown_block_types(&self.doc.transact());
        let (members, _) = page_list_members(
            &automation,
            &self.read_entries_view(),
            &BTreeMap::new(),
            &shown_types,
        );
        let mut overrides = BTreeMap::new();
        if !effective_deadline_iso.is_empty() {
            overrides.insert(block_id.to_owned(), effective_deadline_iso);
        }
        let (stored, previous) = self.automation_inputs(
            &automation,
            &LocalChanges::default(),
            [&members, &members],
            Some(&overrides),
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
                &planrs_automation::Fired::PollDeadline {
                    block_id: block_id.to_owned(),
                    deadline: deadline_iso.to_owned(),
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

    /// Runs a server-only automation triggered by a plugin background event
    /// (`DR-0093`, `FR-AUTO-275`, `FR-AUTO-276`, `FR-AUTO-280`), binding the
    /// typed payload to `trigger` and allowing multi-round plugin calls.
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
        self.run_plugin_triggered_automation_with_actor(
            id,
            installation_id,
            trigger,
            inputs_json,
            payload,
            None,
            now,
            plugins,
        )
    }

    /// [`Self::run_plugin_triggered_automation_with`], attributing any posted
    /// comments to `actor_id` (`DR-0102`, `FR-AUTO-300`).
    #[allow(clippy::too_many_arguments)]
    pub fn run_plugin_triggered_automation_with_actor(
        &mut self,
        id: &str,
        installation_id: &str,
        trigger: &str,
        inputs_json: &str,
        payload: &Value,
        actor_id: Option<&str>,
        now: i64,
        plugins: planrs_automation::Answers<'_>,
    ) -> Result<AutomationRun, CrdtError> {
        let value = self
            .automations()
            .into_iter()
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

    /// What a run reads (DR-0066, DR-0102): the document's properties, the
    /// fields of every block the automation names and of every member its
    /// lists hold or held before the change, synthesized comment and poll
    /// aggregates, and each changed property/field/block as it was before.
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
            }
        }
        let mut poll_blocks: BTreeSet<String> = automation
            .context
            .values()
            .filter_map(|handle| handle.poll_block().map(str::to_owned))
            .collect();
        for trigger in &automation.when {
            if let planrs_automation::Trigger::PollDeadline { block, .. } = trigger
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
            .filter(|id| !comment_blocks.contains(id) && !poll_blocks.contains(id))
            .collect();
        let shown_types = if blocks.is_empty()
            && comment_blocks.is_empty()
            && poll_blocks.is_empty()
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
                // A field of another kind than its block's type declares
                // is not there (FR-AUTO-091); an entry's label is read from
                // the labels root below, never from a field, while a table
                // row's column id may be any string (`label` included).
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
            // An entry's label as `whole_block` reads it: the plain text of
            // its label in the labels root, empty when it has none there.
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
        // A label in the labels root changed: what it showed before, plain
        // text already; none when it had no label there.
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
            if comment_blocks.contains(block) || poll_blocks.contains(block) {
                continue;
            }
            let block_type = block_types.get(block).map(String::as_str);
            if matches!(block_type, Some("comment" | "poll_option")) {
                continue;
            }
            for (field, before) in fields {
                // A field named as the label is not what a run reads of an
                // entry (its label comes from `changes.labels`), while a table
                // row's column id `label` is a cell field.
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

        // DR-0102 (`FR-AUTO-300`–`302`): synthesize normalized fields and
        // before-change reaction/like/dislike snapshots for referenced comments.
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

        // DR-0102 (`FR-AUTO-303`–`306`): synthesize normalized poll config,
        // option vote aggregates, and before-change snapshots for referenced polls.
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
        Ok((stored, previous))
    }

    /// Moves the ids its automations stored with rules name by `ids` (each
    /// original's id to its copy's), as a copy of a page holds them
    /// (`FR-AUTO-129`): written as they are, each was sound in its page.
    pub fn rewrite_automation_ids(
        &mut self,
        ids: &BTreeMap<String, String>,
    ) -> Result<bool, CrdtError> {
        let mut moved_any = false;
        for (id, value) in self.automations() {
            let moved = planrs_automation::rewrite_ids(&value, ids);
            if moved == value {
                continue;
            }
            let moved = json_to_any(&moved)?;
            let mut txn = self.doc.transact_mut();
            self.automations.try_update(&mut txn, id.as_str(), moved);
            moved_any = true;
        }
        Ok(moved_any)
    }

    /// Tells this document which page it is, so its automations stored with
    /// rules read their own page's values (DR-0074 package E4a).
    pub fn set_page_id(&mut self, id: &str) {
        self.automation_page = Some(id.to_owned());
    }

    /// Sets the acting member UUID used as `author` when an automation appends
    /// a comment on this document (`DR-0102`, `FR-AUTO-300`).
    pub fn set_actor_id(&mut self, actor: Option<&str>) {
        self.automation_actor = actor.and_then(planrs_automation::normalize_uuid);
    }

    /// The names the app knows the values of its automations by, each
    /// generated name to its current name: every message of a run names
    /// values so (DR-0074 decision 9).
    pub fn set_automation_labels(&mut self, labels: BTreeMap<String, String>) {
        self.automation_labels = labels;
    }

    /// The names a message of `automation` gives its values: the app's,
    /// over what the core knows of them.
    fn labels_for(&self, automation: &planrs_automation::Automation) -> BTreeMap<String, String> {
        let mut labels = planrs_automation::labels_of(automation);
        labels.extend(
            self.automation_labels
                .iter()
                .map(|(name, label)| (name.clone(), label.clone())),
        );
        labels
    }

    /// The handles this document, the page `this`, resolves for the values
    /// an automation of the page `page` names (DR-0074 package E4a), by
    /// their generated names: what a device hands a run beside the write.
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

    /// Reads a stored automation (DR-0062): one stored with rules resolved
    /// against this page's values ([`Self::automation_lookup`]).
    pub fn parse_automation(&self, value: &Value) -> Result<planrs_automation::Automation, String> {
        if !planrs_automation::has_rules(value) {
            return planrs_automation::parse(value);
        }
        let mut automation = planrs_automation::parse(value)?;
        // The page its loader declared, never one its nodes name: a copy
        // whose page is not known finds none of its own values, so such an
        // automation is refused and never runs on another page.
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

    /// Extracts a table's columns from its shown children (`blocks_inside`),
    /// inferring `item_type` for `list` columns from `preferred_row` (if any)
    /// or the first row cell that carries one (`FR-AUTO-223`).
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

    /// What this document, the page `this`, holds of a value node of an
    /// automation of the page `page` (DR-0070 decision 4, DR-0074 package
    /// E4a, DR-0060 stage 3, `FR-AUTO-223`): a property by its id, typed
    /// from what it holds; on the automation's own page also a checklist,
    /// an entry, an entry's field (DR-0066), or a table, a row, or a cell
    /// resolved natively from the page's shown `column` and `row` blocks.
    /// Another page's property on the automation's own page is
    /// [`planrs_automation::Lookup::Unloaded`] (`FR-AUTO-222`); another
    /// page's blocks, entries, rows, or cells are never read here
    /// (`FR-AUTO-044`, [`planrs_automation::Lookup::Gone`]).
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

    /// Why `automation` cannot read a block of the page it names, or `None`
    /// (FR-AUTO-081, FR-AUTO-090, FR-AUTO-223): a list of the page whose
    /// block the page no longer shows or is neither the checklist nor table
    /// expected, or an entry/row whose block is gone or not inside a
    /// checklist/table of the page. A view only points at a block of another
    /// page: nothing reads or writes through it.
    fn misnamed_block(&self, automation: &planrs_automation::Automation) -> Option<String> {
        use planrs_automation::Handle;
        // A variable of one stored with WHEN, IF, and THEN is named as
        // written; a value of one with rules by its label.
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
            .filter(|(_, handle)| !handle.is_poll_in_page() && !handle.is_poll_field_in_page())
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

    /// Runs `automation`, writes what it returns in one transaction, and
    /// records its execution trace into `map:automation-traces` for every
    /// terminal outcome (`DR-0096`, `FR-AUTO-284`, `FR-AUTO-286`, `FR-AUTO-287`).
    /// Intermediate `NeedsCall` rounds write nothing. A write that cannot be
    /// made writes nothing of document content while recording its failed trace
    /// (`FR-AUTO-011`).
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
        // NFR-AUTO-002: a panic computing it is a failed run; nothing was
        // written yet, so the document is as it was.
        let scheduled = plugins.is_some();
        let labels = self.labels_for(automation);
        let contained_outcome = planrs_automation::contained(|| {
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
                // DR-0096: intermediate NeedsCall rounds write nothing to the CRDT.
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
                // DR-0071 decision 5 (FR-AUTO-202): by rule, the writes made
                // all together.
                planrs_automation::Round::Done {
                    outcome:
                        ref outcome @ planrs_automation::Outcome::Rules {
                            ref rules,
                            ref writes,
                        },
                    made,
                } => {
                    let trace_status = status_for_outcome(outcome);
                    let rules = rules.clone();
                    let writes = writes.clone();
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

    /// Writes what an automation run returned for this document, all or
    /// nothing, in one transaction, and returns the index of each write
    /// that changed a value (FR-AUTO-084). Every write is checked first: one
    /// that names another document, or a document and a block, a field of
    /// a block the document does not show, a field its block's type does
    /// not have or a value not of the field's kind, or that removes a
    /// field, writes nothing. An entry's label is written as the plain text
    /// given, escaped, in place of its formatting; text it already shows
    /// writes nothing (FR-AUTO-040). The writes run no automation
    /// (FR-AUTO-013). On a page read by id, a property's name is resolved
    /// to the oldest property carrying it, which is set or removed, or, for
    /// a value, created, `now` its creation time (DR-0068 (l)).
    /// Allocates a fresh `UUIDv7` block id that is neither in `page_blocks` nor
    /// already reserved in `used`, without panicking if randomness fails
    /// (`FR-AUTO-238`).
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
            label: Option<String>,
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
            /// Plain text over an entry's label in the labels root: the
            /// entry's id and the text.
            Label(String, String),
            /// A new checklist entry appended inside a shown checklist block
            /// (`FR-AUTO-238`).
            AppendEntry {
                parent: String,
                block: BlockWrite,
            },
            /// Full entry list replacement inside a shown checklist block
            /// (`FR-AUTO-248`).
            ReplaceChecklist {
                parent: String,
                updates: Vec<EntryUpdate>,
                appends: Vec<BlockWrite>,
                removals: Vec<String>,
            },
            /// Full row list replacement inside a shown table block
            /// (`FR-AUTO-264`, DR-0087).
            ReplaceTable {
                parent: String,
                updates: Vec<TableRowUpdate>,
                appends: Vec<BlockWrite>,
                removals: Vec<String>,
            },
            /// A new comment or 1-level reply appended inside a shown `comments`
            /// block (`DR-0102`, `FR-AUTO-300`, `FR-COLLAB-088`).
            AppendComment {
                parent: String,
                block: BlockWrite,
                author: String,
            },
            /// Setting or clearing `poll.closed` in `map:blocks` (`DR-0102`,
            /// `FR-AUTO-303`).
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
            if body.is_empty() {
                return Err(refused("a comment body cannot be blank".into()));
            }
            if body.chars().count() > planrs_automation::MAX_COMMENT_BODY_CHARS {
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
        // What the run's earlier writes create and remove, so a later write
        // of a name lands where they left it.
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
                            + u8::from(write.set_poll_closed);
                        if special_flags > 1 {
                            return Err(refused(
                                "a block write can use at most one special mode".into(),
                            ));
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
                                // FR-COMMENT-016: flatten chained reply_to links
                                // to the thread's top-level root comment.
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
                            let entry_id = self.next_entry_id(&txn, now, &mut allocated_entries)?;
                            let entry_json = serde_json::json!({
                                "id": entry_id,
                                "type": "entry",
                                "checked": checked,
                                "label": label,
                                "indent": 0,
                            });
                            let block_write = Self::stored_page_block(&entry_json)?;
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
                                    Some(label.clone())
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
                                let entry_id =
                                    self.next_entry_id(&txn, now, &mut allocated_entries)?;
                                let entry_json = serde_json::json!({
                                    "id": entry_id,
                                    "type": "entry",
                                    "checked": checked,
                                    "label": label,
                                    "indent": 0,
                                });
                                let block_write = Self::stored_page_block(&entry_json)?;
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
                            // FR-AUTO-224: verify the row lies inside a shown
                            // table and `name` is a shown column inside that
                            // same table; allow clearing via `None`/`null`.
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
                            // DR-0102 (FR-AUTO-300, FR-COMMENT-011): only
                            // `resolved` is writable on a comment block; `false`
                            // removes the field rather than storing `false`.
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
                        let Some(value) = &write.value else {
                            return Err(refused(format!(
                                "'{name}' is a field of a block, which is set, never removed"
                            )));
                        };
                        // An entry's label is plain text over its label in
                        // the labels root (FR-AUTO-040), never a field.
                        if block_type == "entry"
                            && name == LABEL_FIELD
                            && let Value::String(text) = value
                        {
                            if Self::planned_label_unchanged(&txn, block, text)? {
                                planned.push(Planned::Unchanged);
                            } else {
                                planned.push(Planned::Label(block.clone(), text.clone()));
                            }
                            continue;
                        }
                        // The kind the block's type declares is the
                        // automation's to keep (FR-AUTO-084); the document
                        // takes any (FR-COLLAB-038).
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
                        {
                            return Err(refused("a block write needs a target block".into()));
                        }
                        // On a page read by id a name is trimmed as a
                        // property's name is, the system keys' included
                        // (DR-0068 (l)).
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
        // What this copy's own writes changed before stays theirs; what the
        // automation writes is forgotten below.
        self.absorb_local_changes();
        // A label written through the bridge is written as `apply_update`
        // applies an update: an error or a panic discards the whole run's
        // write. With none, the run writes in a plain transaction.
        let guarded = planned.iter().any(|planned| {
            matches!(
                planned,
                Planned::Label(..)
                    | Planned::AppendEntry { .. }
                    | Planned::AppendComment { .. }
                    | Planned::ReplaceChecklist { .. }
                    | Planned::ReplaceTable { .. }
            )
        });
        let write = |txn: &mut yrs::TransactionMut<'_>| {
            let mut changed = Vec::new();
            for (index, planned) in planned.into_iter().enumerate() {
                let wrote = match planned {
                    Planned::Property(name, Some(value)) => {
                        self.properties.try_update(txn, name, value)
                    }
                    Planned::Property(name, None) => self.properties.remove(txn, name).is_some(),
                    Planned::ById(write, value) => self.write_by_id(txn, write, value),
                    Planned::Field(key, value) => self.fields.try_update(txn, key, value),
                    Planned::RemoveField(key) => self.fields.remove(txn, &key).is_some(),
                    Planned::Label(block, text) => {
                        write_label_plain(txn, &block, &text)?;
                        true
                    }
                    Planned::AppendEntry { parent, block } => {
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
                            if let Some(text) = update.label {
                                write_label_plain(txn, &update.id, &text)?;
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
                        true
                    }
                    Planned::PollClosed { block, record } => {
                        self.page_blocks.try_update(txn, block, record)
                    }
                    Planned::Unchanged => false,
                };
                if wrote {
                    changed.push(index);
                }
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

    /// Whether an automation's plain `text` is what the label of the entry
    /// `block` already shows, so writing it writes nothing (FR-AUTO-040):
    /// its label in the labels root; an entry with none there shows no
    /// text, and is given its label by the write. A label holding what the
    /// format does not list is refused before anything is written
    /// (FR-CHECK-083).
    fn planned_label_unchanged<T: ReadTxn>(
        txn: &T,
        block: &str,
        text: &str,
    ) -> Result<bool, CrdtError> {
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

/// Attributes CRDT property-write commit duration (`write_us`) onto the trace's
/// timeline so no unattributed trailing void appears after the last step
/// (`FR-AUTO-298`).
///
/// When the run has a single successful write step (`Set`, `Append`, `ForEach`,
/// or `Write`) that is already the terminal step at `base_duration_us`, the
/// commit time extends that write step (and any enclosing `Invoke` container
/// step ending at `base_duration_us`). Otherwise an explicit `"Apply writes"`
/// step is appended within [`planrs_automation::MAX_TRACE_STEPS`].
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

/// Records a failed CRDT write-commit step while respecting
/// [`planrs_automation::MAX_TRACE_STEPS`] (`FR-AUTO-298`).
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
