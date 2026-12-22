use std::collections::{HashMap, HashSet};

use chrono::Utc;
use planrs_api::{
    FolderPropertySchemaRecord, PropertySchemaEntry, ResolvedFolderPropertySchema,
    folder_ancestors_chain, folder_has_own_schema, resolve_folder_property_schema,
    strip_overridden_entries, validate_folder_move_compatibility, validate_property_schema_entries,
    validate_schema_extension,
};
use serde_json::Value;

use crate::{
    auth::{AccessControl, WORKSPACE_FOLDER},
    controller::{
        access::{
            AccessPrincipal, can_manage_workspace, direct_readable_document_ids,
            effective_relations, normalize_folder_key,
        },
        error::{ServiceError, service_backend},
        events::broadcast_document_update,
        router::AppState,
    },
    crdt::CrdtDocument,
    ports::repository::{DocumentCommand, DocumentId, UpdateOutcome, UserId},
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct IndexFolderNode {
    pub(crate) folder_key: String,
    pub(crate) parent_block_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct MovedIndexFolder {
    pub(crate) moving_folder_key: String,
    pub(crate) subtree_folder_keys: Vec<String>,
    pub(crate) old_parent_folder_key: Option<String>,
    pub(crate) new_parent_folder_key: Option<String>,
    pub(crate) key_changed: bool,
}

pub(crate) fn index_folder_snapshot(document: &CrdtDocument) -> HashMap<String, IndexFolderNode> {
    let mut nodes = HashMap::new();
    for (id, raw_folder, parent_block_id) in document.folder_blocks() {
        let Some(folder_key) = normalize_folder_key(&raw_folder) else {
            continue;
        };
        nodes.insert(
            id,
            IndexFolderNode {
                folder_key,
                parent_block_id,
            },
        );
    }
    nodes
}

fn descendant_folder_keys(root_id: &str, nodes: &HashMap<String, IndexFolderNode>) -> Vec<String> {
    let mut children_by_parent: HashMap<&str, Vec<&str>> = HashMap::new();
    for (id, node) in nodes {
        if let Some(parent) = node.parent_block_id.as_deref() {
            children_by_parent
                .entry(parent)
                .or_default()
                .push(id.as_str());
        }
    }
    let mut keys = Vec::new();
    let mut seen: HashSet<&str> = HashSet::from([root_id]);
    let mut stack: Vec<&str> = children_by_parent.get(root_id).cloned().unwrap_or_default();
    while let Some(child_id) = stack.pop() {
        if !seen.insert(child_id) {
            continue;
        }
        if let Some(node) = nodes.get(child_id) {
            keys.push(node.folder_key.clone());
        }
        if let Some(grand_children) = children_by_parent.get(child_id) {
            stack.extend(grand_children.iter().copied());
        }
    }
    keys
}

fn parent_folder_prefix(folder_key: &str) -> Option<String> {
    folder_key
        .rsplit_once('/')
        .map(|(parent, _)| parent.to_string())
        .filter(|parent| !parent.is_empty())
}

pub(crate) fn diff_moved_index_folders(
    before: &HashMap<String, IndexFolderNode>,
    after: &HashMap<String, IndexFolderNode>,
) -> Vec<MovedIndexFolder> {
    let mut moved = Vec::new();
    for (block_id, before_node) in before {
        let Some(after_node) = after.get(block_id) else {
            continue;
        };
        let parent_changed = before_node.parent_block_id != after_node.parent_block_id;
        let key_changed = before_node.folder_key != after_node.folder_key;
        if !parent_changed && !key_changed {
            continue;
        }
        let mut subtree_keys = descendant_folder_keys(block_id, before);
        for key in descendant_folder_keys(block_id, after) {
            if !subtree_keys.contains(&key) {
                subtree_keys.push(key);
            }
        }
        let (old_parent_folder_key, new_parent_folder_key) = if parent_changed {
            (
                before_node
                    .parent_block_id
                    .as_deref()
                    .and_then(|parent_id| before.get(parent_id))
                    .map(|node| node.folder_key.clone()),
                after_node
                    .parent_block_id
                    .as_deref()
                    .and_then(|parent_id| after.get(parent_id))
                    .map(|node| node.folder_key.clone()),
            )
        } else {
            (
                parent_folder_prefix(&before_node.folder_key),
                parent_folder_prefix(&after_node.folder_key),
            )
        };
        moved.push(MovedIndexFolder {
            moving_folder_key: before_node.folder_key.clone(),
            subtree_folder_keys: subtree_keys,
            old_parent_folder_key,
            new_parent_folder_key,
            key_changed,
        });
    }
    moved
}

pub(crate) fn diff_removed_index_folders(
    before: &HashMap<String, IndexFolderNode>,
    after: &HashMap<String, IndexFolderNode>,
) -> Vec<String> {
    let remaining_keys: HashSet<&str> = after
        .values()
        .map(|node| node.folder_key.as_str())
        .collect();
    let mut removed = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    for (block_id, before_node) in before {
        if after.contains_key(block_id) {
            continue;
        }
        let key = before_node.folder_key.as_str();
        if key == WORKSPACE_FOLDER || remaining_keys.contains(key) || !seen.insert(key) {
            continue;
        }
        removed.push(before_node.folder_key.clone());
    }
    removed
}

pub(crate) fn diff_rekeyed_index_folders(
    before: &HashMap<String, IndexFolderNode>,
    after: &HashMap<String, IndexFolderNode>,
) -> Vec<(String, String)> {
    let kept_unchanged_keys: HashSet<&str> = after
        .iter()
        .filter_map(|(block_id, after_node)| {
            let unchanged = before
                .get(block_id)
                .is_some_and(|before_node| before_node.folder_key == after_node.folder_key);
            unchanged.then_some(after_node.folder_key.as_str())
        })
        .collect();
    let mut rekeyed = Vec::new();
    let mut seen_old: HashSet<&str> = HashSet::new();
    let mut seen_new: HashSet<&str> = HashSet::new();
    for (block_id, before_node) in before {
        let Some(after_node) = after.get(block_id) else {
            continue;
        };
        let old_key = before_node.folder_key.as_str();
        let new_key = after_node.folder_key.as_str();
        if old_key == new_key
            || old_key == WORKSPACE_FOLDER
            || new_key == WORKSPACE_FOLDER
            || kept_unchanged_keys.contains(old_key)
            || !seen_old.insert(old_key)
            || !seen_new.insert(new_key)
        {
            continue;
        }
        rekeyed.push((
            before_node.folder_key.clone(),
            after_node.folder_key.clone(),
        ));
    }
    rekeyed.sort();
    rekeyed
}

pub(crate) fn validate_moved_index_folder(
    moved: &MovedIndexFolder,
    subtree_has_documents: bool,
    records: &[FolderPropertySchemaRecord],
) -> Result<(), String> {
    if moved.key_changed {
        if folder_has_own_schema(&moved.moving_folder_key, records) {
            return Err("Cannot move a folder that defines its own property schema".to_string());
        }
        let prefix = format!("{}/", moved.moving_folder_key.trim().trim_matches('/'));
        if moved
            .subtree_folder_keys
            .iter()
            .any(|key| folder_has_own_schema(key, records))
            || records.iter().any(|record| {
                !record.entries.is_empty()
                    && record
                        .folder_key
                        .trim()
                        .trim_matches('/')
                        .starts_with(&prefix)
            })
        {
            return Err(
                "Cannot move a folder because a subfolder defines its own property schema"
                    .to_string(),
            );
        }
    }
    validate_folder_move_compatibility(
        &moved.moving_folder_key,
        &moved.subtree_folder_keys,
        subtree_has_documents,
        moved.old_parent_folder_key.as_deref(),
        moved.new_parent_folder_key.as_deref(),
        records,
    )
}

async fn readable_schema_folder_keys(
    state: &AppState,
    principal: &AccessPrincipal,
) -> Result<Option<HashSet<String>>, ServiceError> {
    if can_manage_workspace(state, principal)
        .await
        .map_err(service_backend)?
    {
        return Ok(None);
    }
    let relations = effective_relations(state, principal)
        .await
        .map_err(service_backend)?;
    let mut allowed = HashSet::new();
    if !principal.is_public() {
        allowed.insert(WORKSPACE_FOLDER.to_string());
    }
    for relation in &relations {
        if relation.object_type == "folder"
            && AccessControl::relation_access(&relation.relation).can_read()
        {
            for ancestor in folder_ancestors_chain(relation.object_id.as_str()) {
                allowed.insert(ancestor);
            }
        }
    }
    let direct_docs = direct_readable_document_ids(&relations);
    if !direct_docs.is_empty() {
        let summaries = state
            .dependencies
            .document_repository
            .get_document_summaries(&direct_docs)
            .await
            .map_err(service_backend)?;
        for summary in summaries {
            if let Some(folder) = summary
                .properties
                .get("folder")
                .and_then(Value::as_str)
                .and_then(normalize_folder_key)
            {
                for ancestor in folder_ancestors_chain(&folder) {
                    allowed.insert(ancestor);
                }
            }
        }
    }
    Ok(Some(allowed))
}

fn folder_is_covered_by_readable(folder_key: &str, allowed: &HashSet<String>) -> bool {
    if allowed.contains(folder_key) {
        return true;
    }
    folder_ancestors_chain(folder_key)
        .into_iter()
        .any(|ancestor| allowed.contains(&ancestor))
}

pub(crate) async fn resolve_folder_schema(
    state: &AppState,
    folder_key: &str,
) -> Result<ResolvedFolderPropertySchema, ServiceError> {
    let chain = folder_ancestors_chain(folder_key);
    let records = state
        .dependencies
        .document_repository
        .get_folder_property_schemas(&chain)
        .await
        .map_err(service_backend)?;
    Ok(resolve_folder_property_schema(folder_key, &records))
}

pub(crate) async fn list_folder_property_schemas_service(
    state: &AppState,
    principal: &AccessPrincipal,
) -> Result<Vec<FolderPropertySchemaRecord>, ServiceError> {
    let all = state
        .dependencies
        .document_repository
        .list_folder_property_schemas()
        .await
        .map_err(service_backend)?;
    let Some(allowed) = readable_schema_folder_keys(state, principal).await? else {
        return Ok(all);
    };
    if allowed.is_empty() {
        return Ok(Vec::new());
    }
    let relations = effective_relations(state, principal)
        .await
        .map_err(service_backend)?;
    let control = AccessControl::for_principal(principal.auth_principal(), relations, Vec::new());
    Ok(all
        .into_iter()
        .filter(|record| {
            allowed.contains(&record.folder_key)
                || control.folder_access(&record.folder_key).can_read()
        })
        .collect())
}

pub(crate) async fn get_folder_property_schema_service(
    state: &AppState,
    principal: &AccessPrincipal,
    raw_folder_key: &str,
) -> Result<ResolvedFolderPropertySchema, ServiceError> {
    let folder_key = normalize_folder_key(raw_folder_key)
        .ok_or_else(|| ServiceError::BadRequest("Invalid folder key".to_string()))?;
    if let Some(allowed) = readable_schema_folder_keys(state, principal).await? {
        let relations = effective_relations(state, principal)
            .await
            .map_err(service_backend)?;
        let control =
            AccessControl::for_principal(principal.auth_principal(), relations, Vec::new());
        if !control.folder_access(&folder_key).can_read()
            && !folder_is_covered_by_readable(&folder_key, &allowed)
        {
            return Err(ServiceError::Forbidden);
        }
    }
    resolve_folder_schema(state, &folder_key).await
}

pub(crate) async fn reconcile_document_with_folder_schema(
    state: &AppState,
    document_id: DocumentId,
    actor_id: UserId,
    folder_key: &str,
    schema_version: u64,
    schema: Vec<PropertySchemaEntry>,
) -> Result<bool, ServiceError> {
    if schema.is_empty() {
        return Ok(false);
    }
    let now_ms = Utc::now().timestamp_millis();
    let command = DocumentCommand::ReconcilePropertySchema {
        page_id: document_id.to_string(),
        folder_key: folder_key.to_string(),
        schema_version,
        schema,
        now: now_ms,
    };
    let outcome = state
        .dependencies
        .document_repository
        .apply_command(document_id, actor_id, command)
        .await
        .map_err(service_backend)?;
    if let Some(UpdateOutcome::Stored(event)) = outcome {
        broadcast_document_update(state, document_id, event);
        return Ok(true);
    }
    Ok(false)
}

#[tracing::instrument(name = "workspace.set_folder_property_schema", skip_all)]
pub(crate) async fn set_folder_property_schema_service(
    state: &AppState,
    principal: &AccessPrincipal,
    raw_folder_key: &str,
    raw_entries: Vec<PropertySchemaEntry>,
) -> Result<ResolvedFolderPropertySchema, ServiceError> {
    if principal.subject_id.user_id().is_none() {
        return Err(ServiceError::Forbidden);
    }
    if !can_manage_workspace(state, principal)
        .await
        .map_err(service_backend)?
    {
        return Err(ServiceError::Forbidden);
    }
    let folder_key = normalize_folder_key(raw_folder_key)
        .ok_or_else(|| ServiceError::BadRequest("Invalid folder key".to_string()))?;
    let pages = state
        .dependencies
        .document_repository
        .list_pages_in_folder_subtree(&folder_key)
        .await
        .map_err(service_backend)?;
    if !pages.is_empty() {
        return Err(ServiceError::BadRequest(
            "Cannot change property schema while the directory or its subfolders contain documents"
                .to_string(),
        ));
    }
    let entries =
        validate_property_schema_entries(&raw_entries).map_err(ServiceError::BadRequest)?;

    let chain = folder_ancestors_chain(&folder_key);
    let ancestor_records = state
        .dependencies
        .document_repository
        .get_folder_property_schemas(&chain)
        .await
        .map_err(service_backend)?;
    let current = resolve_folder_property_schema(&folder_key, &ancestor_records);
    validate_schema_extension(&entries, &current.inherited_entries)
        .map_err(ServiceError::BadRequest)?;

    let descendants = state
        .dependencies
        .document_repository
        .list_descendant_folder_property_schemas(&folder_key)
        .await
        .map_err(service_backend)?;
    let mut descendant_updates = Vec::new();
    for descendant in &descendants {
        if let Some(cleaned) = strip_overridden_entries(&descendant.entries, &entries) {
            descendant_updates.push((descendant.folder_key.clone(), cleaned));
        }
    }

    let saved = state
        .dependencies
        .document_repository
        .upsert_folder_property_schema(&folder_key, &entries, &descendant_updates)
        .await
        .map_err(service_backend)?;

    let mut all_records: Vec<FolderPropertySchemaRecord> = ancestor_records
        .into_iter()
        .filter(|record| record.folder_key != folder_key)
        .collect();
    all_records.push(saved.clone());
    let updated_desc_map: HashMap<&str, &Vec<PropertySchemaEntry>> = descendant_updates
        .iter()
        .map(|(key, cleaned)| (key.as_str(), cleaned))
        .collect();
    for mut descendant in descendants {
        if let Some(cleaned) = updated_desc_map.get(descendant.folder_key.as_str()) {
            descendant.entries.clone_from(cleaned);
            descendant.version = saved.version;
            descendant.updated_at.clone_from(&saved.updated_at);
        }
        all_records.push(descendant);
    }

    tracing::info!(
        target: "audit",
        event = "folder.property_schema_updated",
        actor_id = %principal.subject_id,
        folder_key = %folder_key,
        version = saved.version,
        properties = saved.entries.len(),
        "Updated folder property schema"
    );

    Ok(resolve_folder_property_schema(&folder_key, &all_records))
}
