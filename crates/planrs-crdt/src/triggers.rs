use std::collections::{BTreeMap, HashSet};

use planrs_automation::{
    BlockRecord, DocumentTriggerProjection, DocumentTriggerView, FiredTriggerPayload,
    TriggerDerivationContext, TriggerFireContext, TriggerKey, TriggerRegistry,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use yrs::{Any, Array, Map as _, Transact};

use crate::blocks::split_field_key;
use crate::{CrdtDocument, any_to_json, lock};

#[derive(Debug, Default)]
pub(crate) struct TriggerDirty {
    blocks: bool,
    properties: bool,
}

impl TriggerDirty {
    pub(crate) fn mark_blocks(&mut self) {
        self.blocks = true;
    }

    pub(crate) fn mark_properties(&mut self) {
        self.properties = true;
    }

    pub(crate) fn clear(&mut self) {
        self.blocks = false;
        self.properties = false;
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TriggerCapableBlock {
    pub id: String,
    pub block_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    pub label: String,
}

pub(crate) fn block_type_from_any(any: &Any) -> Option<&str> {
    let Any::Map(map) = any else {
        return None;
    };
    match map.get("type") {
        Some(Any::String(kind)) => Some(kind.as_ref()),
        _ => None,
    }
}

pub(crate) fn block_type_from_json(value: Option<&Value>) -> Option<&str> {
    value?.get("type")?.as_str()
}

fn block_label(
    block_type: &str,
    data: &Map<String, Value>,
    fields: &BTreeMap<String, Value>,
    default_name: &str,
) -> String {
    let non_empty = |v: Option<&Value>| {
        v.and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };
    if let Some(question) = data
        .get("poll")
        .and_then(Value::as_object)
        .and_then(|poll| non_empty(poll.get("question")))
    {
        return question;
    }
    if let Some(title) = non_empty(fields.get("title")).or_else(|| non_empty(data.get("title"))) {
        return title;
    }
    if let Some(label) = non_empty(fields.get("label")).or_else(|| non_empty(data.get("label"))) {
        return label;
    }
    if block_type == "comments"
        && let Some(title) = data
            .get("comments")
            .and_then(Value::as_object)
            .and_then(|c| non_empty(c.get("title")))
    {
        return title;
    }
    if block_type == "recurring"
        && let Some(title) = data
            .get("recurring")
            .and_then(Value::as_object)
            .and_then(|r| non_empty(r.get("title")))
    {
        return title;
    }
    default_name.to_owned()
}

impl CrdtDocument {
    #[must_use]
    pub fn has_trigger_relevant_blocks(&self) -> bool {
        let registry = TriggerRegistry::global();
        let txn = self.doc.transact();
        for (_, value) in self.page_blocks.iter(&txn) {
            if let yrs::Out::Any(any) = value
                && block_type_from_any(&any)
                    .is_some_and(|kind| registry.is_trigger_relevant_block_type(kind))
            {
                return true;
            }
        }
        false
    }

    #[must_use]
    pub fn take_triggers_dirty(&self) -> bool {
        let state = std::mem::take(&mut *lock(&self.triggers_dirty));
        state.blocks || (state.properties && self.has_trigger_relevant_blocks())
    }

    #[must_use]
    pub fn trigger_view(&self) -> DocumentTriggerView {
        let registry = TriggerRegistry::global();
        let txn = self.doc.transact();
        let mut seen = HashSet::new();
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
            let ids: HashSet<&str> = shown.iter().map(String::as_str).collect();
            self.shown_block_parents(&txn, &ids)
        };
        let mut blocks: BTreeMap<String, BlockRecord> = BTreeMap::new();
        let mut children: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut relevant_ids: HashSet<String> = HashSet::new();
        for id in shown {
            let Some(yrs::Out::Any(raw)) = self.page_blocks.get(&txn, &id) else {
                continue;
            };
            let Some(kind) = block_type_from_any(&raw).map(str::to_owned) else {
                continue;
            };
            if !registry.is_trigger_relevant_block_type(&kind) {
                continue;
            }
            let Ok(Value::Object(data)) = any_to_json(raw) else {
                continue;
            };
            if data.get("id").and_then(Value::as_str) != Some(id.as_str()) {
                continue;
            }
            let parent_id = parents.get(&id).cloned();
            if let Some(ref parent) = parent_id {
                children.entry(parent.clone()).or_default().push(id.clone());
            }
            relevant_ids.insert(id.clone());
            blocks.insert(
                id.clone(),
                BlockRecord {
                    id,
                    block_type: kind,
                    parent_id,
                    data,
                    fields: BTreeMap::new(),
                },
            );
        }
        if relevant_ids.is_empty() {
            return DocumentTriggerView {
                page_id: self
                    .declared_page()
                    .or(self.automation_page.as_deref())
                    .map(str::to_owned),
                blocks,
                children,
                properties: Map::new(),
            };
        }
        for (key, value) in self.fields.iter(&txn) {
            let (Some((block_id, field)), yrs::Out::Any(any)) = (split_field_key(key), value)
            else {
                continue;
            };
            if !relevant_ids.contains(block_id) {
                continue;
            }
            if let Ok(json_val) = any_to_json(any)
                && let Some(record) = blocks.get_mut(block_id)
            {
                record.fields.insert(field.to_owned(), json_val);
            }
        }
        drop(txn);
        let properties = self.get_properties().unwrap_or_default();
        DocumentTriggerView {
            page_id: self
                .declared_page()
                .or(self.automation_page.as_deref())
                .map(str::to_owned),
            blocks,
            children,
            properties,
        }
    }

    #[must_use]
    pub fn derive_triggers(&self, ctx: &TriggerDerivationContext<'_>) -> DocumentTriggerProjection {
        let view = self.trigger_view();
        TriggerRegistry::global().derive_document_triggers(&view, ctx)
    }

    #[must_use]
    pub fn evaluate_due_trigger(
        &self,
        key: &TriggerKey,
        ctx: &TriggerFireContext<'_>,
    ) -> Option<FiredTriggerPayload> {
        let view = self.trigger_view();
        TriggerRegistry::global().evaluate_due_trigger(&view, key, ctx)
    }

    #[must_use]
    pub fn trigger_capable_blocks(&self) -> Vec<TriggerCapableBlock> {
        let registry = TriggerRegistry::global();
        let view = self.trigger_view();
        let txn = self.doc.transact();
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for value in self.page_block_order.iter(&txn) {
            let yrs::Out::Any(Any::String(id_ref)) = value else {
                continue;
            };
            let id = id_ref.to_string();
            if !seen.insert(id.clone()) {
                continue;
            }
            let Some(block) = view.blocks.get(&id) else {
                continue;
            };
            let Some(descriptor) = registry.catalog().block(&block.block_type) else {
                continue;
            };
            out.push(TriggerCapableBlock {
                id: block.id.clone(),
                block_type: block.block_type.clone(),
                parent_id: block.parent_id.clone(),
                label: block_label(
                    &block.block_type,
                    &block.data,
                    &block.fields,
                    &descriptor.display_name,
                ),
            });
        }
        out
    }
}
