use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::{ExecutionLocality, TriggerMode};
use crate::dsl::Type;
use crate::plugins::{CatalogPlugin, PluginCatalog, PluginTrigger};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SubscriptionScope {
    Exact,
    Children { child_block_type: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TriggerConfigParam {
    pub name: String,
    pub label: String,
    #[serde(rename = "type")]
    pub value_type: Type,
    pub required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub about: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TriggerKindDescriptor {
    pub id: String,
    pub dsl_event: String,
    pub label: String,
    pub summary_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    pub mode: TriggerMode,
    pub locality: ExecutionLocality,
    pub supports_plugin_calls: bool,
    pub default_for_block: bool,
    pub payload: Type,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub payload_fields: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub payload_about: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub config_params: Vec<TriggerConfigParam>,
}

impl TriggerKindDescriptor {
    #[must_use]
    pub fn from_plugin_trigger(plugin: &CatalogPlugin, trigger: &PluginTrigger) -> Self {
        Self {
            id: format!("plugin.{}.{}", plugin.id, trigger.name),
            dsl_event: trigger.name.clone(),
            label: format!("{}.{}", plugin.name, trigger.name),
            summary_label: trigger.name.clone(),
            hint: (!trigger.about.is_empty()).then(|| trigger.about.clone()),
            mode: TriggerMode::Event,
            locality: ExecutionLocality::ServerOnly,
            supports_plugin_calls: true,
            default_for_block: false,
            payload: trigger.payload.clone(),
            payload_fields: trigger.fields.clone(),
            payload_about: trigger.about.clone(),
            config_params: trigger
                .params
                .iter()
                .map(|param| TriggerConfigParam {
                    name: param.name.clone(),
                    label: param.name.clone(),
                    value_type: param.ty.clone(),
                    required: true,
                    about: (!param.about.is_empty()).then(|| param.about.clone()),
                })
                .collect(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlockTriggerDescriptor {
    pub block_type: String,
    pub display_name: String,
    pub subscription_scope: SubscriptionScope,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub child_block_types: Vec<String>,
    pub triggers: Vec<TriggerKindDescriptor>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginTriggerSourceDescriptor {
    pub installation_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub summary: String,
    pub triggers: Vec<TriggerKindDescriptor>,
}

impl PluginTriggerSourceDescriptor {
    #[must_use]
    pub fn from_catalog_plugin(plugin: &CatalogPlugin) -> Self {
        Self {
            installation_id: plugin.id.clone(),
            name: plugin.name.clone(),
            summary: plugin.summary.clone(),
            triggers: plugin
                .triggers
                .iter()
                .map(|trigger| TriggerKindDescriptor::from_plugin_trigger(plugin, trigger))
                .collect(),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlockTriggerCatalog {
    pub blocks: Vec<BlockTriggerDescriptor>,
}

impl BlockTriggerCatalog {
    #[must_use]
    pub fn block(&self, block_type: &str) -> Option<&BlockTriggerDescriptor> {
        self.blocks
            .iter()
            .find(|descriptor| descriptor.block_type == block_type)
    }

    #[must_use]
    pub fn find_trigger(
        &self,
        block_type: &str,
        dsl_event: &str,
    ) -> Option<&TriggerKindDescriptor> {
        self.block(block_type)?
            .triggers
            .iter()
            .find(|trigger| trigger.dsl_event == dsl_event)
    }

    #[must_use]
    pub fn find_by_id(
        &self,
        trigger_kind: &str,
    ) -> Option<(&BlockTriggerDescriptor, &TriggerKindDescriptor)> {
        for block in &self.blocks {
            if let Some(trigger) = block
                .triggers
                .iter()
                .find(|trigger| trigger.id == trigger_kind)
            {
                return Some((block, trigger));
            }
        }
        None
    }

    #[must_use]
    pub fn is_known_dsl_event(&self, dsl_event: &str) -> bool {
        self.blocks.iter().any(|block| {
            block
                .triggers
                .iter()
                .any(|trigger| trigger.dsl_event == dsl_event)
        })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TriggerCatalog {
    pub blocks: Vec<BlockTriggerDescriptor>,
    #[serde(default)]
    pub plugins: Vec<PluginTriggerSourceDescriptor>,
}

impl TriggerCatalog {
    #[must_use]
    pub fn from_parts(blocks: BlockTriggerCatalog, plugin_catalog: &PluginCatalog) -> Self {
        let plugins = plugin_catalog
            .plugins
            .iter()
            .filter(|plugin| !plugin.triggers.is_empty())
            .map(PluginTriggerSourceDescriptor::from_catalog_plugin)
            .collect();
        Self {
            blocks: blocks.blocks,
            plugins,
        }
    }
}
