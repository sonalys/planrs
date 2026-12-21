use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

use serde_json::{Map, Value};

use super::descriptor::{BlockTriggerCatalog, BlockTriggerDescriptor, TriggerKindDescriptor};
use super::providers::{
    CommentsTriggerProvider, PollTriggerProvider, RecurringContainerTriggerProvider,
    RecurringTaskTriggerProvider,
};
use super::{
    BlockRecord, DerivedTrigger, DocumentTriggerProjection, DocumentTriggerView,
    FiredTriggerPayload, TriggerDerivationContext, TriggerEventContext, TriggerFireContext,
    TriggerKey, TriggerOwner, TriggerOwnerKind,
};

pub trait TriggerProvider: Send + Sync {
    fn block_type(&self) -> &'static str;

    fn watched_child_block_types(&self) -> &'static [&'static str] {
        &[]
    }

    fn descriptor(&self) -> BlockTriggerDescriptor;

    fn derive_scheduled(
        &self,
        block: &BlockRecord,
        doc: &DocumentTriggerView,
        ctx: &TriggerDerivationContext<'_>,
    ) -> Vec<DerivedTrigger>;

    fn build_scheduled_firing(
        &self,
        block: &BlockRecord,
        trigger: &DerivedTrigger,
        doc: &DocumentTriggerView,
        ctx: &TriggerFireContext<'_>,
    ) -> Option<FiredTriggerPayload>;

    fn evaluate_events(
        &self,
        block_id: &str,
        dsl_event: &str,
        before: Option<&BlockRecord>,
        after: Option<&BlockRecord>,
        doc: &DocumentTriggerView,
        ctx: &TriggerEventContext<'_>,
    ) -> Vec<FiredTriggerPayload> {
        let _ = (block_id, dsl_event, before, after, doc, ctx);
        Vec::new()
    }

    fn needs_document_writers(&self, _trigger_kind: &str) -> bool {
        false
    }

    fn resolve_property_dependency(
        &self,
        _trigger_kind: &str,
        _source_properties: &Map<String, Value>,
        _source_property: &str,
    ) -> Option<(i64, String)> {
        None
    }
}

pub struct TriggerRegistry {
    providers: Vec<Box<dyn TriggerProvider>>,
    by_block_type: BTreeMap<String, usize>,
    catalog: BlockTriggerCatalog,
    relevant_block_types: BTreeSet<String>,
}

impl TriggerRegistry {
    #[must_use]
    pub fn global() -> &'static Self {
        static GLOBAL: OnceLock<TriggerRegistry> = OnceLock::new();
        GLOBAL.get_or_init(|| {
            Self::with_providers(vec![
                Box::new(PollTriggerProvider),
                Box::new(RecurringContainerTriggerProvider),
                Box::new(RecurringTaskTriggerProvider),
                Box::new(CommentsTriggerProvider),
            ])
        })
    }

    #[must_use]
    pub fn with_providers(providers: Vec<Box<dyn TriggerProvider>>) -> Self {
        let mut by_block_type = BTreeMap::new();
        let mut descriptors = Vec::with_capacity(providers.len());
        let mut relevant_block_types = BTreeSet::new();
        for (idx, provider) in providers.iter().enumerate() {
            let block_type = provider.block_type().to_owned();
            relevant_block_types.insert(block_type.clone());
            for child in provider.watched_child_block_types() {
                relevant_block_types.insert((*child).to_owned());
            }
            by_block_type.insert(block_type, idx);
            descriptors.push(provider.descriptor());
        }
        Self {
            providers,
            by_block_type,
            catalog: BlockTriggerCatalog {
                blocks: descriptors,
            },
            relevant_block_types,
        }
    }

    #[must_use]
    pub fn provider(&self, block_type: &str) -> Option<&dyn TriggerProvider> {
        let idx = *self.by_block_type.get(block_type)?;
        self.providers.get(idx).map(AsRef::as_ref)
    }

    #[must_use]
    pub fn catalog(&self) -> &BlockTriggerCatalog {
        &self.catalog
    }

    #[must_use]
    pub fn registered_block_types(&self) -> BTreeSet<&str> {
        self.by_block_type.keys().map(String::as_str).collect()
    }

    #[must_use]
    pub fn is_trigger_relevant_block_type(&self, block_type: &str) -> bool {
        self.relevant_block_types.contains(block_type)
    }

    #[must_use]
    pub fn find_by_dsl_event(
        &self,
        block_type: &str,
        dsl_event: &str,
    ) -> Option<&TriggerKindDescriptor> {
        self.catalog.find_trigger(block_type, dsl_event)
    }

    #[must_use]
    pub fn find_by_trigger_kind(
        &self,
        trigger_kind: &str,
    ) -> Option<(&BlockTriggerDescriptor, &TriggerKindDescriptor)> {
        self.catalog.find_by_id(trigger_kind)
    }

    #[must_use]
    pub fn find_by_dsl_event_any(
        &self,
        dsl_event: &str,
    ) -> Vec<(&BlockTriggerDescriptor, &TriggerKindDescriptor)> {
        let mut matches = Vec::new();
        for block in &self.catalog.blocks {
            for trigger in &block.triggers {
                if trigger.dsl_event == dsl_event {
                    matches.push((block, trigger));
                }
            }
        }
        matches
    }

    #[must_use]
    pub fn is_known_dsl_event(&self, dsl_event: &str) -> bool {
        self.catalog.is_known_dsl_event(dsl_event)
    }

    #[must_use]
    pub fn needs_document_writers(&self, trigger_kind: &str) -> bool {
        self.providers
            .iter()
            .any(|provider| provider.needs_document_writers(trigger_kind))
    }

    #[must_use]
    pub fn resolve_property_dependency(
        &self,
        trigger_kind: &str,
        source_properties: &Map<String, Value>,
        source_property: &str,
    ) -> Option<(i64, String)> {
        self.providers.iter().find_map(|provider| {
            provider.resolve_property_dependency(trigger_kind, source_properties, source_property)
        })
    }

    #[must_use]
    pub fn derive_document_triggers(
        &self,
        doc: &DocumentTriggerView,
        ctx: &TriggerDerivationContext<'_>,
    ) -> DocumentTriggerProjection {
        let mut owners: Vec<TriggerOwner> = Vec::new();
        let mut seen_owners: BTreeSet<(TriggerOwnerKind, String)> = BTreeSet::new();
        let mut triggers: Vec<DerivedTrigger> = Vec::new();
        for block in doc.blocks.values() {
            let Some(provider) = self.provider(&block.block_type) else {
                continue;
            };
            let derived = provider.derive_scheduled(block, doc, ctx);
            for item in derived {
                if seen_owners.insert((item.owner.kind, item.owner.id.clone())) {
                    owners.push(item.owner.clone());
                }
                triggers.push(item);
            }
        }
        DocumentTriggerProjection { owners, triggers }
    }

    #[must_use]
    pub fn evaluate_due_trigger(
        &self,
        doc: &DocumentTriggerView,
        key: &TriggerKey,
        ctx: &TriggerFireContext<'_>,
    ) -> Option<FiredTriggerPayload> {
        if key.owner_kind != TriggerOwnerKind::Block {
            return None;
        }
        let block = doc.block(&key.owner_id)?;
        let provider = self.provider(&block.block_type)?;
        let derive_ctx = TriggerDerivationContext {
            now_ms: ctx.now_ms,
            document_id: ctx.document_id,
            writers: ctx.writers,
            group_members: ctx.group_members,
            external_properties: ctx.external_properties,
        };
        let derived = provider
            .derive_scheduled(block, doc, &derive_ctx)
            .into_iter()
            .find(|item| item.trigger_kind == key.trigger_kind && item.slot_key == key.slot_key)?;
        provider.build_scheduled_firing(block, &derived, doc, ctx)
    }
}
