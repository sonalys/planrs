use super::router::AppState;
use super::session::AuthenticatedUser;
use crate::{
    auth::{ADMIN_GROUP, AccessControl, AccessLevel, DocumentMeta, Principal},
    ports::repository::{
        DocumentId, DocumentSummary, RepositoryError, RepositoryResult, SubjectId,
    },
};
use axum::extract::Extension;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{Arc, Mutex, PoisonError},
};
use tokio::sync::OnceCell;
type DocumentAccessCell = Arc<OnceCell<Option<(DocumentSummary, AccessLevel)>>>;
type ManageRelationsCell = Arc<OnceCell<bool>>;
type ManageRelationsMap = HashMap<(String, String), ManageRelationsCell>;

enum MemoLookup<T> {
    Miss,
    Hit(T),
}

#[derive(Default)]
struct MemoSnapshot {
    relations: Arc<OnceCell<Vec<crate::auth::AccessRelation>>>,
    all_folder_breaks: Arc<OnceCell<HashMap<String, crate::auth::AccessRelation>>>,
    all_doc_breaks: Arc<OnceCell<HashMap<DocumentId, crate::auth::AccessRelation>>>,
    checked_doc_breaks: Mutex<HashMap<DocumentId, Option<crate::auth::AccessRelation>>>,
    document_with_access: Mutex<HashMap<DocumentId, DocumentAccessCell>>,
    can_manage_workspace: Arc<OnceCell<bool>>,
    can_manage_relations: Mutex<ManageRelationsMap>,
}

impl MemoSnapshot {
    fn new() -> Self {
        Self::default()
    }
}

pub(crate) struct RelationsMemo {
    snapshot: Mutex<Arc<MemoSnapshot>>,
}

impl Default for RelationsMemo {
    fn default() -> Self {
        Self {
            snapshot: Mutex::new(Arc::new(MemoSnapshot::new())),
        }
    }
}

impl RelationsMemo {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    fn current(&self) -> Arc<MemoSnapshot> {
        let guard = self.snapshot.lock().unwrap_or_else(PoisonError::into_inner);
        Arc::clone(&guard)
    }

    async fn get_or_load(
        &self,
        state: &AppState,
        principal: &AccessPrincipal,
    ) -> RepositoryResult<Vec<crate::auth::AccessRelation>> {
        let snapshot = self.current();
        let relations = snapshot
            .relations
            .get_or_try_init(|| async {
                let (relations, folder_breaks, doc_breaks) = effective_relations_for_with_breaks(
                    state,
                    &principal.subject_id,
                    &principal.principal,
                )
                .await?;
                let _ = snapshot.all_folder_breaks.set(folder_breaks);
                let _ = snapshot.all_doc_breaks.set(doc_breaks);
                Ok::<_, RepositoryError>(relations)
            })
            .await?;
        Ok(relations.clone())
    }

    fn document_with_access_cell(&self, document_id: DocumentId) -> DocumentAccessCell {
        let snapshot = self.current();
        let mut guard = snapshot
            .document_with_access
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        Arc::clone(
            guard
                .entry(document_id)
                .or_insert_with(|| Arc::new(OnceCell::new())),
        )
    }

    fn loaded_document_with_access(
        &self,
        document_id: DocumentId,
    ) -> MemoLookup<Option<(DocumentSummary, AccessLevel)>> {
        let snapshot = self.current();
        let cell = {
            let guard = snapshot
                .document_with_access
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            guard.get(&document_id).cloned()
        };
        let Some(cell) = cell else {
            return MemoLookup::Miss;
        };
        match cell.get() {
            Some(loaded) => MemoLookup::Hit(loaded.clone()),
            None => MemoLookup::Miss,
        }
    }

    fn can_manage_relations_cell(&self, object_type: &str, object_id: &str) -> Arc<OnceCell<bool>> {
        let snapshot = self.current();
        let mut guard = snapshot
            .can_manage_relations
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        Arc::clone(
            guard
                .entry((object_type.to_string(), object_id.to_string()))
                .or_insert_with(|| Arc::new(OnceCell::new())),
        )
    }

    pub(crate) fn invalidate(&self) {
        let mut guard = self.snapshot.lock().unwrap_or_else(PoisonError::into_inner);
        *guard = Arc::new(MemoSnapshot::new());
    }
}

#[derive(Clone)]
pub(crate) struct AccessPrincipal {
    pub(crate) subject_id: SubjectId,
    pub(crate) principal: Principal,
    relations_memo: Option<Arc<RelationsMemo>>,
}

impl AccessPrincipal {
    pub(crate) fn authenticated(subject_id: SubjectId, groups: Vec<String>) -> Self {
        Self {
            subject_id,
            principal: Principal::authenticated(groups),
            relations_memo: None,
        }
    }

    pub(crate) fn public() -> Self {
        Self {
            subject_id: SubjectId::public(),
            principal: Principal::Public,
            relations_memo: None,
        }
    }

    pub(crate) fn is_public(&self) -> bool {
        self.principal.is_public()
    }

    pub(crate) fn auth_principal(&self) -> Principal {
        self.principal.clone()
    }
    #[must_use]
    pub(crate) fn with_relations_memo(mut self) -> Self {
        self.relations_memo = Some(Arc::new(RelationsMemo::new()));
        self
    }
    pub(crate) fn invalidate_relations(&self) {
        if let Some(memo) = &self.relations_memo {
            memo.invalidate();
        }
    }

    pub(super) fn from_extension(user: Option<&Extension<AuthenticatedUser>>) -> Self {
        match user {
            Some(Extension(user)) => Self::from_user(user),
            None => Self::public(),
        }
    }

    pub(super) fn from_user(user: &AuthenticatedUser) -> Self {
        Self::authenticated(SubjectId::user(user.user_id), user.groups.clone())
    }
}

pub(crate) fn valid_object_type(object_type: &str) -> bool {
    matches!(object_type, "document" | "folder")
}
pub(crate) fn normalize_folder_key(key: &str) -> Option<String> {
    crate::auth::valid_folder_key(key)
}
pub(crate) fn can_create_in_folder(
    principal: &AccessPrincipal,
    relations: &[crate::auth::AccessRelation],
    key: &str,
) -> bool {
    AccessControl::for_principal(principal.auth_principal(), relations.to_vec(), [])
        .can_create_folder(key)
}
pub(crate) fn can_write_folder(
    principal: &AccessPrincipal,
    relations: &[crate::auth::AccessRelation],
    key: &str,
) -> bool {
    AccessControl::for_principal(principal.auth_principal(), relations.to_vec(), [])
        .can_write_folder(key)
}
fn principal_subjects(subject_id: &SubjectId, principal: &Principal) -> Vec<SubjectId> {
    let mut subjects = Vec::with_capacity(1 + principal.groups().len());
    subjects.push(subject_id.clone());
    if !principal.is_public() {
        for group in principal.groups() {
            subjects.push(SubjectId::group(group));
        }
    }
    subjects
}
fn has_workspace_admin_in_relations(
    principal: &AccessPrincipal,
    relations: &[crate::auth::AccessRelation],
) -> bool {
    relations.iter().any(|relation| {
        relation.object_type == crate::auth::object::SYSTEM
            && relation.object_id.as_str() == crate::auth::WORKSPACE_SYSTEM
            && relation.relation == crate::auth::relation::ADMIN
            && (relation.subject_id == principal.subject_id
                || (principal.principal.has_group(ADMIN_GROUP)
                    && relation.subject_id.group_name() == Some(ADMIN_GROUP)))
    })
}

async fn compute_can_manage_workspace(
    state: &AppState,
    principal: &AccessPrincipal,
) -> RepositoryResult<bool> {
    if let Some(memo) = &principal.relations_memo {
        let snapshot = memo.current();
        if let Some(relations) = snapshot.relations.get() {
            return Ok(has_workspace_admin_in_relations(principal, relations));
        }
    }
    let mut subjects = vec![principal.subject_id.clone()];
    if principal.principal.has_group(ADMIN_GROUP) {
        subjects.push(SubjectId::group(ADMIN_GROUP));
    }
    state
        .dependencies
        .access_repository
        .has_relation(
            &subjects,
            crate::auth::object::SYSTEM,
            crate::auth::WORKSPACE_SYSTEM,
            crate::auth::relation::ADMIN,
        )
        .await
}

pub(crate) async fn can_manage_workspace(
    state: &AppState,
    principal: &AccessPrincipal,
) -> RepositoryResult<bool> {
    if principal.is_public() {
        return Ok(false);
    }
    if let Some(memo) = &principal.relations_memo {
        let snapshot = memo.current();
        return snapshot
            .can_manage_workspace
            .get_or_try_init(|| compute_can_manage_workspace(state, principal))
            .await
            .copied();
    }
    compute_can_manage_workspace(state, principal).await
}
async fn targeted_document_permissions(
    state: &AppState,
    principal: &AccessPrincipal,
    summary: &DocumentSummary,
) -> RepositoryResult<(AccessLevel, bool)> {
    let meta = DocumentMeta::from_properties(summary.id, &summary.properties);
    let known = KnownDocuments::prefetch(
        state,
        principal,
        std::slice::from_ref(summary),
        std::slice::from_ref(&meta),
    )
    .await?;
    let chain = known.chain(meta.clone());
    let doc_ids: Vec<String> = chain.iter().map(|doc| doc.id.to_string()).collect();
    let mut folder_keys = Vec::new();
    let mut seen_folders = HashSet::new();
    for doc in &chain {
        if let Some(folder) = doc
            .folder
            .as_deref()
            .and_then(crate::auth::valid_folder_key)
        {
            for segment in AccessControl::folder_chain(&folder) {
                if seen_folders.insert(segment.clone()) {
                    folder_keys.push(segment);
                }
            }
        }
    }
    let (doc_relations, folder_relations, system_relations) = tokio::try_join!(
        state
            .dependencies
            .access_repository
            .list_object_relations_for("document", &doc_ids),
        async {
            if folder_keys.is_empty() {
                Ok(Vec::new())
            } else {
                state
                    .dependencies
                    .access_repository
                    .list_object_relations_for("folder", &folder_keys)
                    .await
            }
        },
        state
            .dependencies
            .access_repository
            .list_object_relations("system", crate::auth::WORKSPACE_SYSTEM),
    )?;
    let subjects: HashSet<SubjectId> =
        principal_subjects(&principal.subject_id, &principal.principal)
            .into_iter()
            .collect();
    let relations: Vec<crate::auth::AccessRelation> = doc_relations
        .into_iter()
        .chain(folder_relations)
        .chain(system_relations)
        .filter(|relation| {
            relation.subject_id.is_inherit() || subjects.contains(&relation.subject_id)
        })
        .collect();
    let control = AccessControl::for_principal(principal.auth_principal(), relations, chain);
    Ok((
        control.document_access(&meta),
        control.is_document_owner(&meta),
    ))
}
async fn compute_can_manage_document_relations(
    state: &AppState,
    principal: &AccessPrincipal,
    object_id: &str,
) -> RepositoryResult<bool> {
    let direct_from_memo = principal.relations_memo.as_ref().and_then(|memo| {
        let snapshot = memo.current();
        snapshot.relations.get().map(|relations| {
            relations
                .iter()
                .find(|relation| {
                    relation.subject_id == principal.subject_id
                        && relation.object_type == crate::auth::object::DOCUMENT
                        && relation.object_id.as_str() == object_id
                })
                .map(|relation| relation.relation.clone())
        })
    });
    let (is_admin, direct) = match direct_from_memo {
        Some(direct) => (can_manage_workspace(state, principal).await?, direct),
        None => tokio::try_join!(
            can_manage_workspace(state, principal),
            state.dependencies.access_repository.get_relation(
                &principal.subject_id,
                crate::auth::object::DOCUMENT,
                object_id,
            ),
        )?,
    };
    if direct.as_deref() == Some("owner") {
        return Ok(true);
    }
    let Ok(document_id) = DocumentId::parse(object_id) else {
        return Ok(is_admin);
    };
    if let Some(memo) = &principal.relations_memo
        && let MemoLookup::Hit(loaded) = memo.loaded_document_with_access(document_id)
    {
        return match loaded {
            None => Ok(is_admin),
            Some((summary, access))
                if is_admin && summary.deleted_at.is_none() && access.can_write() =>
            {
                Ok(true)
            }
            Some((summary, _)) => {
                let (access, is_owner) =
                    targeted_document_permissions(state, principal, &summary).await?;
                Ok(is_owner || (is_admin && access.can_write()))
            }
        };
    }
    let Some(summary) = state
        .dependencies
        .document_repository
        .get_document_summary(document_id)
        .await?
    else {
        return Ok(is_admin);
    };
    let (access, is_owner) = targeted_document_permissions(state, principal, &summary).await?;
    Ok(is_owner || (is_admin && access.can_write()))
}

async fn targeted_folder_permissions(
    state: &AppState,
    principal: &AccessPrincipal,
    folder_key: &str,
) -> RepositoryResult<(AccessLevel, bool)> {
    let Some(normalized) = normalize_folder_key(folder_key) else {
        return Ok((AccessLevel::None, false));
    };
    let chain = AccessControl::folder_chain(&normalized);
    let (folder_relations, system_relations) = tokio::try_join!(
        state
            .dependencies
            .access_repository
            .list_object_relations_for("folder", &chain),
        state
            .dependencies
            .access_repository
            .list_object_relations("system", crate::auth::WORKSPACE_SYSTEM),
    )?;
    let subjects: HashSet<SubjectId> =
        principal_subjects(&principal.subject_id, &principal.principal)
            .into_iter()
            .collect();
    let relations: Vec<crate::auth::AccessRelation> = folder_relations
        .into_iter()
        .chain(system_relations)
        .filter(|relation| {
            relation.subject_id.is_inherit() || subjects.contains(&relation.subject_id)
        })
        .collect();
    let control = AccessControl::for_principal(principal.auth_principal(), relations, []);
    Ok((
        control.folder_access(&normalized),
        control.is_folder_owner(&normalized),
    ))
}

async fn compute_can_manage_folder_relations(
    state: &AppState,
    principal: &AccessPrincipal,
    object_id: &str,
) -> RepositoryResult<bool> {
    let Some(folder_key) = normalize_folder_key(object_id) else {
        return Ok(false);
    };
    let direct_from_memo = principal.relations_memo.as_ref().and_then(|memo| {
        let snapshot = memo.current();
        snapshot.relations.get().map(|relations| {
            relations
                .iter()
                .find(|relation| {
                    relation.subject_id == principal.subject_id
                        && relation.object_type == crate::auth::object::FOLDER
                        && normalize_folder_key(relation.object_id.as_str()).as_deref()
                            == Some(folder_key.as_str())
                })
                .map(|relation| relation.relation.clone())
        })
    });
    let (is_admin, direct) = match direct_from_memo {
        Some(direct) => (can_manage_workspace(state, principal).await?, direct),
        None => tokio::try_join!(
            can_manage_workspace(state, principal),
            state.dependencies.access_repository.get_relation(
                &principal.subject_id,
                crate::auth::object::FOLDER,
                &folder_key,
            ),
        )?,
    };
    if direct.as_deref() == Some("owner") {
        return Ok(true);
    }
    let (access, is_owner) = targeted_folder_permissions(state, principal, &folder_key).await?;
    Ok(is_owner || (is_admin && access.can_write()))
}

pub(crate) async fn can_manage_relations(
    state: &AppState,
    principal: &AccessPrincipal,
    object_type: &str,
    object_id: &str,
) -> RepositoryResult<bool> {
    if principal.is_public() {
        return Ok(false);
    }
    match object_type {
        "document" => {
            if let Some(memo) = &principal.relations_memo {
                let cell = memo.can_manage_relations_cell(object_type, object_id);
                return cell
                    .get_or_try_init(|| {
                        compute_can_manage_document_relations(state, principal, object_id)
                    })
                    .await
                    .copied();
            }
            compute_can_manage_document_relations(state, principal, object_id).await
        }
        "folder" => {
            if let Some(memo) = &principal.relations_memo {
                let cell = memo.can_manage_relations_cell(object_type, object_id);
                return cell
                    .get_or_try_init(|| {
                        compute_can_manage_folder_relations(state, principal, object_id)
                    })
                    .await
                    .copied();
            }
            compute_can_manage_folder_relations(state, principal, object_id).await
        }
        _ => can_manage_workspace(state, principal).await,
    }
}
pub(crate) fn direct_readable_document_ids(
    relations: &[crate::auth::AccessRelation],
) -> Vec<DocumentId> {
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    for relation in relations {
        if relation.object_type == crate::auth::object::DOCUMENT
            && matches!(
                relation.relation.as_str(),
                crate::auth::relation::OWNER
                    | crate::auth::relation::VIEWER
                    | crate::auth::relation::EDITOR
            )
            && let Ok(id) = DocumentId::parse(relation.object_id.as_str())
            && seen.insert(id)
        {
            ids.push(id);
        }
    }
    ids
}
pub(crate) async fn append_inheritance_breaks_for_metas(
    state: &AppState,
    metas: &[DocumentMeta],
    relations: &mut Vec<crate::auth::AccessRelation>,
) -> RepositoryResult<()> {
    let mut known_docs: HashSet<DocumentId> = HashSet::new();
    let mut known_folders: HashSet<String> = HashSet::new();
    for relation in relations.iter() {
        if !relation.subject_id.is_inherit() || relation.relation != crate::auth::relation::NONE {
            continue;
        }
        if relation.object_type == crate::auth::object::DOCUMENT {
            if let Ok(id) = DocumentId::parse(relation.object_id.as_str()) {
                known_docs.insert(id);
            }
        } else if relation.object_type == crate::auth::object::FOLDER
            && let Some(folder) = crate::auth::valid_folder_key(relation.object_id.as_str())
        {
            known_folders.insert(folder);
        }
    }
    let mut doc_ids = Vec::new();
    let mut folder_keys = Vec::new();
    for meta in metas {
        if known_docs.insert(meta.id) {
            doc_ids.push(meta.id);
        }
        if let Some(folder) = meta
            .folder
            .as_deref()
            .and_then(crate::auth::valid_folder_key)
        {
            for segment in AccessControl::folder_chain(&folder) {
                if segment != crate::auth::WORKSPACE_FOLDER && known_folders.insert(segment.clone())
                {
                    folder_keys.push(segment);
                }
            }
        }
    }
    if doc_ids.is_empty() && folder_keys.is_empty() {
        return Ok(());
    }
    let breaks = state
        .dependencies
        .access_repository
        .list_inheritance_breaks(&doc_ids, &folder_keys)
        .await?;
    relations.extend(breaks);
    Ok(())
}
async fn append_inheritance_breaks_for_metas_for_principal(
    state: &AppState,
    principal: &AccessPrincipal,
    metas: &[DocumentMeta],
    relations: &mut Vec<crate::auth::AccessRelation>,
) -> RepositoryResult<()> {
    let Some(memo) = &principal.relations_memo else {
        return append_inheritance_breaks_for_metas(state, metas, relations).await;
    };
    let snapshot = memo.current();
    let mut known_docs: HashSet<DocumentId> = HashSet::new();
    let mut known_folders: HashSet<String> = HashSet::new();
    for relation in relations.iter() {
        if !relation.subject_id.is_inherit() || relation.relation != crate::auth::relation::NONE {
            continue;
        }
        if relation.object_type == crate::auth::object::DOCUMENT {
            if let Ok(id) = DocumentId::parse(relation.object_id.as_str()) {
                known_docs.insert(id);
            }
        } else if relation.object_type == crate::auth::object::FOLDER
            && let Some(folder) = crate::auth::valid_folder_key(relation.object_id.as_str())
        {
            known_folders.insert(folder);
        }
    }
    let all_folder_breaks = snapshot.all_folder_breaks.get();
    let all_doc_breaks = snapshot.all_doc_breaks.get();
    let mut doc_ids = Vec::new();
    let mut folder_keys = Vec::new();
    {
        let checked = snapshot
            .checked_doc_breaks
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        for meta in metas {
            if known_docs.insert(meta.id) {
                if let Some(doc_breaks) = all_doc_breaks {
                    if let Some(relation) = doc_breaks.get(&meta.id) {
                        relations.push(relation.clone());
                    }
                } else {
                    match checked.get(&meta.id) {
                        Some(Some(relation)) => relations.push(relation.clone()),
                        Some(None) => {}
                        None => doc_ids.push(meta.id),
                    }
                }
            }
            if let Some(folder) = meta
                .folder
                .as_deref()
                .and_then(crate::auth::valid_folder_key)
            {
                for segment in AccessControl::folder_chain(&folder) {
                    if segment != crate::auth::WORKSPACE_FOLDER
                        && known_folders.insert(segment.clone())
                    {
                        if let Some(folder_breaks) = all_folder_breaks {
                            if let Some(relation) = folder_breaks.get(&segment) {
                                relations.push(relation.clone());
                            }
                        } else {
                            folder_keys.push(segment);
                        }
                    }
                }
            }
        }
    }
    if doc_ids.is_empty() && folder_keys.is_empty() {
        return Ok(());
    }
    let breaks = state
        .dependencies
        .access_repository
        .list_inheritance_breaks(&doc_ids, &folder_keys)
        .await?;
    if !doc_ids.is_empty() {
        let mut by_doc: HashMap<DocumentId, crate::auth::AccessRelation> = HashMap::new();
        for relation in &breaks {
            if relation.object_type == crate::auth::object::DOCUMENT
                && let Ok(id) = DocumentId::parse(relation.object_id.as_str())
            {
                by_doc.insert(id, relation.clone());
            }
        }
        let mut checked = snapshot
            .checked_doc_breaks
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        for id in doc_ids {
            checked.insert(id, by_doc.remove(&id));
        }
    }
    relations.extend(breaks);
    Ok(())
}

async fn effective_relations_for_with_breaks(
    state: &AppState,
    subject_id: &SubjectId,
    principal: &Principal,
) -> RepositoryResult<(
    Vec<crate::auth::AccessRelation>,
    HashMap<String, crate::auth::AccessRelation>,
    HashMap<DocumentId, crate::auth::AccessRelation>,
)> {
    let mut subjects = principal_subjects(subject_id, principal);
    if !subjects.iter().any(SubjectId::is_inherit) {
        subjects.push(SubjectId::inherit());
    }
    let raw = state
        .dependencies
        .access_repository
        .list_subjects_relations(&subjects)
        .await?;
    let mut relations = Vec::with_capacity(raw.len());
    let mut all_folder_breaks = Vec::new();
    let mut folder_break_map = HashMap::new();
    let mut doc_break_map = HashMap::new();
    for relation in raw {
        if relation.subject_id.is_inherit() {
            if relation.relation != crate::auth::relation::NONE {
                continue;
            }
            if relation.object_type == crate::auth::object::FOLDER {
                if let Some(folder) = crate::auth::valid_folder_key(relation.object_id.as_str()) {
                    folder_break_map.insert(folder, relation.clone());
                }
                all_folder_breaks.push(relation);
            } else if relation.object_type == crate::auth::object::DOCUMENT
                && let Ok(id) = DocumentId::parse(relation.object_id.as_str())
            {
                doc_break_map.insert(id, relation);
            }
        } else {
            relations.push(relation);
        }
    }
    if !doc_break_map.is_empty() {
        for id in direct_readable_document_ids(&relations) {
            if let Some(relation) = doc_break_map.get(&id) {
                relations.push(relation.clone());
            }
        }
    }
    if !all_folder_breaks.is_empty() {
        relations.extend(crate::auth::principal_relevant_folder_breaks(
            principal,
            &relations,
            &all_folder_breaks,
        ));
    }
    Ok((relations, folder_break_map, doc_break_map))
}

pub(super) async fn effective_relations_for(
    state: &AppState,
    subject_id: &SubjectId,
    principal: &Principal,
) -> RepositoryResult<Vec<crate::auth::AccessRelation>> {
    Ok(
        effective_relations_for_with_breaks(state, subject_id, principal)
            .await?
            .0,
    )
}

pub(crate) async fn effective_relations(
    state: &AppState,
    principal: &AccessPrincipal,
) -> RepositoryResult<Vec<crate::auth::AccessRelation>> {
    if let Some(memo) = &principal.relations_memo {
        return memo.get_or_load(state, principal).await;
    }
    effective_relations_for(state, &principal.subject_id, &principal.principal).await
}
#[tracing::instrument(
    name = "access.document_context",
    skip_all,
    fields(document_id = %document.id)
)]
pub(super) async fn document_access_context(
    state: &AppState,
    principal: &AccessPrincipal,
    document: &DocumentSummary,
) -> RepositoryResult<(AccessControl, Vec<DocumentMeta>)> {
    let (control, mut chains) =
        document_access_contexts(state, principal, std::slice::from_ref(document)).await?;
    let chain = chains.pop().ok_or_else(|| {
        RepositoryError::storage("Failed to resolve document access")(
            "no access context for the document".to_string(),
        )
    })?;
    Ok((control, chain))
}
async fn build_access_contexts(
    state: &AppState,
    principal: &AccessPrincipal,
    documents: &[DocumentSummary],
    metas: Vec<DocumentMeta>,
    known: &KnownDocuments,
    mut relations: Vec<crate::auth::AccessRelation>,
) -> RepositoryResult<(AccessControl, Vec<Vec<DocumentMeta>>)> {
    let mut chains = Vec::with_capacity(metas.len());
    let mut held = HashMap::new();
    for (summary, meta) in documents.iter().zip(metas) {
        let chain = if principal.is_public() && summary.deleted_at.is_some() {
            vec![meta]
        } else {
            let chain = known.chain(meta);
            for meta in &chain {
                held.entry(meta.id).or_insert_with(|| meta.clone());
            }
            chain
        };
        chains.push(chain);
    }
    let held_metas: Vec<DocumentMeta> = held.into_values().collect();
    append_inheritance_breaks_for_metas_for_principal(
        state,
        principal,
        &held_metas,
        &mut relations,
    )
    .await?;
    let control = AccessControl::for_principal(principal.auth_principal(), relations, held_metas);
    Ok((control, chains))
}
#[tracing::instrument(
    name = "access.document_contexts",
    skip_all,
    fields(documents = documents.len())
)]
pub(super) async fn document_access_contexts_with_relations(
    state: &AppState,
    principal: &AccessPrincipal,
    documents: &[DocumentSummary],
    relations: Vec<crate::auth::AccessRelation>,
) -> RepositoryResult<(AccessControl, Vec<Vec<DocumentMeta>>)> {
    if documents.is_empty() {
        return Ok((
            AccessControl::for_principal(principal.auth_principal(), Vec::new(), []),
            Vec::new(),
        ));
    }
    let metas: Vec<DocumentMeta> = documents
        .iter()
        .map(|document| DocumentMeta::from_properties(document.id, &document.properties))
        .collect();
    let known = KnownDocuments::prefetch(state, principal, documents, &metas).await?;
    build_access_contexts(state, principal, documents, metas, &known, relations).await
}

#[tracing::instrument(
    name = "access.document_contexts",
    skip_all,
    fields(documents = documents.len())
)]
pub(super) async fn document_access_contexts(
    state: &AppState,
    principal: &AccessPrincipal,
    documents: &[DocumentSummary],
) -> RepositoryResult<(AccessControl, Vec<Vec<DocumentMeta>>)> {
    if documents.is_empty() {
        return Ok((
            AccessControl::for_principal(principal.auth_principal(), Vec::new(), []),
            Vec::new(),
        ));
    }
    let metas: Vec<DocumentMeta> = documents
        .iter()
        .map(|document| DocumentMeta::from_properties(document.id, &document.properties))
        .collect();
    let (relations, known) = tokio::try_join!(
        effective_relations(state, principal),
        KnownDocuments::prefetch(state, principal, documents, &metas),
    )?;
    build_access_contexts(state, principal, documents, metas, &known, relations).await
}
fn parent_id(meta: &DocumentMeta) -> Option<DocumentId> {
    meta.parent
        .as_deref()
        .and_then(|parent| DocumentId::parse(parent).ok())
}
struct KnownDocuments(HashMap<DocumentId, Option<DocumentMeta>>);

impl KnownDocuments {
    async fn prefetch(
        state: &AppState,
        principal: &AccessPrincipal,
        summaries: &[DocumentSummary],
        documents: &[DocumentMeta],
    ) -> RepositoryResult<Self> {
        let public = principal.is_public();
        let mut known: HashMap<DocumentId, Option<DocumentMeta>> = summaries
            .iter()
            .zip(documents)
            .map(|(summary, meta)| {
                let visible = !(public && summary.deleted_at.is_some());
                (meta.id, visible.then(|| meta.clone()))
            })
            .collect();
        let mut roots: Vec<DocumentId> = Vec::new();
        let mut seen_roots: HashSet<DocumentId> = HashSet::new();
        for (summary, meta) in summaries.iter().zip(documents) {
            if public && summary.deleted_at.is_some() {
                continue;
            }
            if let Some(parent) = parent_id(meta)
                && !known.contains_key(&parent)
                && seen_roots.insert(parent)
            {
                roots.push(parent);
            }
            for &referrer in meta.blob_referrers() {
                if !known.contains_key(&referrer) && seen_roots.insert(referrer) {
                    roots.push(referrer);
                }
            }
        }
        if !roots.is_empty() {
            let fetched = state
                .dependencies
                .document_repository
                .get_document_summaries_with_ancestors(&roots, crate::auth::MAX_ANCESTORS)
                .await?;
            for id in roots {
                known.insert(id, None);
            }
            for summary in fetched {
                if public && summary.deleted_at.is_some() {
                    known.insert(summary.id, None);
                } else {
                    known.insert(
                        summary.id,
                        Some(DocumentMeta::from_properties(
                            summary.id,
                            &summary.properties,
                        )),
                    );
                }
            }
        }
        Ok(Self(known))
    }
    fn chain(&self, document: DocumentMeta) -> Vec<DocumentMeta> {
        let parent = document.parent.clone();
        let referrers = document.blob_referrers().to_vec();
        let mut visited = HashSet::from([document.id]);
        let mut documents = vec![document];
        self.push_ancestors(parent, &mut visited, &mut documents);
        for referrer in referrers {
            if !visited.insert(referrer) {
                continue;
            }
            let Some(meta) = self.get(referrer) else {
                continue;
            };
            let parent = meta.parent.clone();
            documents.push(meta);
            self.push_ancestors(parent, &mut visited, &mut documents);
        }
        documents
    }
    fn push_ancestors(
        &self,
        mut parent: Option<String>,
        visited: &mut HashSet<DocumentId>,
        documents: &mut Vec<DocumentMeta>,
    ) {
        let mut depth = 0;
        while let Some(parent_id) = parent.take() {
            if depth >= crate::auth::MAX_ANCESTORS {
                break;
            }
            let Ok(parent_uuid) = DocumentId::parse(&parent_id) else {
                break;
            };
            if !visited.insert(parent_uuid) {
                break;
            }
            let Some(meta) = self.get(parent_uuid) else {
                break;
            };
            parent.clone_from(&meta.parent);
            documents.push(meta);
            depth += 1;
        }
    }
    fn get(&self, id: DocumentId) -> Option<DocumentMeta> {
        self.0.get(&id).and_then(Option::as_ref).cloned()
    }
}

#[tracing::instrument(name = "access.document_control", skip_all)]
pub(crate) async fn document_access_control(
    state: &AppState,
    principal: &AccessPrincipal,
    document: &DocumentSummary,
) -> RepositoryResult<AccessControl> {
    Ok(document_access_context(state, principal, document).await?.0)
}
async fn blob_access_with_relations(
    state: &AppState,
    principal: &AccessPrincipal,
    blob: DocumentMeta,
    mut relations: Vec<crate::auth::AccessRelation>,
) -> RepositoryResult<AccessLevel> {
    append_inheritance_breaks_for_metas_for_principal(
        state,
        principal,
        std::slice::from_ref(&blob),
        &mut relations,
    )
    .await?;
    let own = AccessControl::for_principal(
        principal.auth_principal(),
        relations.clone(),
        vec![blob.clone()],
    );
    if own.can_read_document(&blob) {
        return Ok(AccessLevel::Read);
    }
    let mut seen = HashSet::from([blob.id]);
    let referrers: Vec<DocumentId> = blob
        .blob_referrers()
        .iter()
        .copied()
        .filter(|id| seen.insert(*id))
        .collect();
    if referrers.is_empty() {
        return Ok(AccessLevel::None);
    }
    let summaries = state
        .dependencies
        .document_repository
        .get_document_summaries_with_ancestors(&referrers, crate::auth::MAX_ANCESTORS)
        .await?;
    let public = principal.is_public();
    let mut documents = Vec::with_capacity(summaries.len() + 1);
    documents.push(blob.clone());
    for summary in summaries {
        if public && summary.deleted_at.is_some() {
            continue;
        }
        documents.push(DocumentMeta::from_properties(
            summary.id,
            &summary.properties,
        ));
    }
    append_inheritance_breaks_for_metas_for_principal(state, principal, &documents, &mut relations)
        .await?;
    let control = AccessControl::for_principal(principal.auth_principal(), relations, documents);
    if control.can_read_document(&blob) {
        Ok(AccessLevel::Read)
    } else {
        Ok(AccessLevel::None)
    }
}

async fn blob_access(
    state: &AppState,
    principal: &AccessPrincipal,
    blob: DocumentMeta,
) -> RepositoryResult<AccessLevel> {
    let relations = effective_relations(state, principal).await?;
    blob_access_with_relations(state, principal, blob, relations).await
}

#[tracing::instrument(name = "access.document", skip_all)]
pub(super) async fn document_access_with_relations(
    state: &AppState,
    principal: &AccessPrincipal,
    document: &DocumentSummary,
    relations: Vec<crate::auth::AccessRelation>,
) -> RepositoryResult<AccessLevel> {
    let meta = DocumentMeta::from_properties(document.id, &document.properties);
    let access = if meta.content_type == crate::auth::BLOB_CONTENT_TYPE {
        blob_access_with_relations(state, principal, meta, relations).await?
    } else {
        document_access_contexts_with_relations(
            state,
            principal,
            std::slice::from_ref(document),
            relations,
        )
        .await?
        .0
        .document_access(&meta)
    };
    Ok(effective_access(
        principal,
        access,
        document.deleted_at.is_some(),
    ))
}

#[tracing::instrument(name = "access.document", skip_all)]
pub(crate) async fn document_access(
    state: &AppState,
    principal: &AccessPrincipal,
    document: &DocumentSummary,
) -> RepositoryResult<AccessLevel> {
    let meta = DocumentMeta::from_properties(document.id, &document.properties);
    let access = if meta.content_type == crate::auth::BLOB_CONTENT_TYPE {
        blob_access(state, principal, meta).await?
    } else {
        document_access_control(state, principal, document)
            .await?
            .document_access(&meta)
    };
    Ok(effective_access(
        principal,
        access,
        document.deleted_at.is_some(),
    ))
}
pub(crate) fn effective_access(
    principal: &AccessPrincipal,
    access: AccessLevel,
    deleted: bool,
) -> AccessLevel {
    if deleted {
        if !principal.is_public() && access.can_read() {
            AccessLevel::Read
        } else {
            AccessLevel::None
        }
    } else {
        access
    }
}
async fn load_document_with_access(
    state: &AppState,
    principal: &AccessPrincipal,
    document_id: DocumentId,
) -> RepositoryResult<Option<(DocumentSummary, AccessLevel)>> {
    let (document, relations) = tokio::try_join!(
        state
            .dependencies
            .document_repository
            .get_document_summary(document_id),
        effective_relations(state, principal),
    )?;
    let Some(document) = document else {
        return Ok(None);
    };
    let access = document_access_with_relations(state, principal, &document, relations).await?;
    Ok(Some((document, access)))
}

#[tracing::instrument(
    name = "access.document_with_access",
    skip_all,
    fields(document_id = %document_id)
)]
pub(crate) async fn document_with_access(
    state: &AppState,
    principal: &AccessPrincipal,
    document_id: DocumentId,
) -> RepositoryResult<Option<(DocumentSummary, AccessLevel)>> {
    if let Some(memo) = &principal.relations_memo {
        let cell = memo.document_with_access_cell(document_id);
        let result = cell
            .get_or_try_init(|| load_document_with_access(state, principal, document_id))
            .await?;
        return Ok(result.clone());
    }
    load_document_with_access(state, principal, document_id).await
}

#[tracing::instrument(
    name = "access.document_by_id",
    skip_all,
    fields(document_id = %document_id)
)]
pub(crate) async fn document_access_by_id(
    state: &AppState,
    principal: &AccessPrincipal,
    document_id: DocumentId,
) -> RepositoryResult<Option<AccessLevel>> {
    Ok(document_with_access(state, principal, document_id)
        .await?
        .map(|(_, access)| access))
}

#[tracing::instrument(
    name = "access.filter_readable_users",
    skip_all,
    fields(document_id = %summary.id, candidates = users.len())
)]
pub(super) async fn filter_readable_users_for_document(
    state: &AppState,
    summary: &DocumentSummary,
    users: &[crate::ports::repository::UserSummary],
) -> RepositoryResult<HashSet<crate::ports::repository::UserId>> {
    if users.is_empty() {
        return Ok(HashSet::new());
    }
    let meta = DocumentMeta::from_properties(summary.id, &summary.properties);
    let prefetch_principal =
        AccessPrincipal::authenticated(SubjectId::user(users[0].id), Vec::new());
    let known = KnownDocuments::prefetch(
        state,
        &prefetch_principal,
        std::slice::from_ref(summary),
        std::slice::from_ref(&meta),
    )
    .await?;
    let chain = known.chain(meta.clone());
    let doc_ids: Vec<String> = chain.iter().map(|doc| doc.id.to_string()).collect();
    let mut folder_keys = Vec::new();
    let mut seen_folders = HashSet::new();
    for doc in &chain {
        if let Some(folder) = doc
            .folder
            .as_deref()
            .and_then(crate::auth::valid_folder_key)
        {
            for segment in AccessControl::folder_chain(&folder) {
                if seen_folders.insert(segment.clone()) {
                    folder_keys.push(segment);
                }
            }
        }
    }
    let (doc_relations, folder_relations, system_relations) = tokio::try_join!(
        state
            .dependencies
            .access_repository
            .list_object_relations_for("document", &doc_ids),
        async {
            if folder_keys.is_empty() {
                Ok(Vec::new())
            } else {
                state
                    .dependencies
                    .access_repository
                    .list_object_relations_for("folder", &folder_keys)
                    .await
            }
        },
        state
            .dependencies
            .access_repository
            .list_object_relations("system", crate::auth::WORKSPACE_SYSTEM),
    )?;
    let all_relations: Vec<crate::auth::AccessRelation> = doc_relations
        .into_iter()
        .chain(folder_relations)
        .chain(system_relations)
        .collect();
    let mut shared_relations: Vec<&crate::auth::AccessRelation> = Vec::new();
    let mut by_user: HashMap<crate::ports::repository::UserId, Vec<&crate::auth::AccessRelation>> =
        HashMap::new();
    for relation in &all_relations {
        if relation.subject_id.is_inherit() || relation.subject_id.is_group() {
            shared_relations.push(relation);
        } else if let Some(uid) = relation.subject_id.user_id() {
            by_user.entry(uid).or_default().push(relation);
        }
    }
    let mut group_can_read: HashMap<Vec<String>, bool> = HashMap::new();
    let mut readable = HashSet::with_capacity(users.len());
    for user in users {
        let user_principal = Principal::authenticated(user.groups.clone());
        let can_read = if let Some(direct_rels) = by_user.get(&user.id) {
            let mut user_relations: Vec<crate::auth::AccessRelation> = shared_relations
                .iter()
                .filter(|relation| {
                    relation.subject_id.is_inherit()
                        || relation
                            .subject_id
                            .group_name()
                            .is_some_and(|group| user_principal.has_group(group))
                })
                .copied()
                .cloned()
                .collect();
            user_relations.extend(direct_rels.iter().copied().cloned());
            let control =
                AccessControl::for_principal(user_principal, user_relations, chain.clone());
            control.document_access(&meta).can_read()
        } else if let Some(&cached) = group_can_read.get(user_principal.groups()) {
            cached
        } else {
            let groups_key = user_principal.groups().to_vec();
            let user_relations: Vec<crate::auth::AccessRelation> = shared_relations
                .iter()
                .filter(|relation| {
                    relation.subject_id.is_inherit()
                        || relation
                            .subject_id
                            .group_name()
                            .is_some_and(|group| user_principal.has_group(group))
                })
                .copied()
                .cloned()
                .collect();
            let control =
                AccessControl::for_principal(user_principal, user_relations, chain.clone());
            let allowed = control.document_access(&meta).can_read();
            group_can_read.insert(groups_key, allowed);
            allowed
        };
        if can_read {
            readable.insert(user.id);
        }
    }
    Ok(readable)
}

#[tracing::instrument(
    name = "access.document_writers",
    skip_all,
    fields(document_id = %document_id)
)]
pub(crate) async fn document_writers(
    state: &AppState,
    principal: &AccessPrincipal,
    document_id: DocumentId,
) -> RepositoryResult<Option<Vec<crate::ports::repository::UserId>>> {
    let Some((summary, access)) = document_with_access(state, principal, document_id).await? else {
        return Ok(None);
    };
    if !access.can_read() {
        return Ok(None);
    }
    if summary.deleted_at.is_some() {
        return Ok(Some(Vec::new()));
    }
    Ok(Some(
        document_writers_with_principal(state, principal, &summary).await?,
    ))
}

pub(crate) fn group_members_from_users(
    users: &[crate::ports::repository::UserSummary],
) -> BTreeMap<String, Vec<String>> {
    let mut by_group: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for user in users {
        let uid = user.id.to_string();
        by_group
            .entry(crate::auth::MEMBER_GROUP.to_owned())
            .or_default()
            .push(uid.clone());
        for group in &user.groups {
            let normalized = group.trim().to_ascii_lowercase();
            if !normalized.is_empty() {
                by_group.entry(normalized).or_default().push(uid.clone());
            }
        }
    }
    for members in by_group.values_mut() {
        members.sort();
        members.dedup();
    }
    by_group
}

pub(crate) async fn document_writers_for_summary(
    state: &AppState,
    summary: &DocumentSummary,
) -> RepositoryResult<Vec<crate::ports::repository::UserId>> {
    if summary.deleted_at.is_some() {
        return Ok(Vec::new());
    }
    let users = state.dependencies.user_repository.list_users().await?;
    document_writers_for_summary_with_users(state, summary, &users).await
}

pub(crate) async fn document_writers_for_summary_with_users(
    state: &AppState,
    summary: &DocumentSummary,
    users: &[crate::ports::repository::UserSummary],
) -> RepositoryResult<Vec<crate::ports::repository::UserId>> {
    if summary.deleted_at.is_some() {
        return Ok(Vec::new());
    }
    let Some(first) = users.first() else {
        return Ok(Vec::new());
    };
    let principal = AccessPrincipal::authenticated(SubjectId::user(first.id), Vec::new());
    document_writers_with_users(state, &principal, summary, users).await
}

pub(crate) async fn document_writers_for_summaries_with_users(
    state: &AppState,
    summaries: &[DocumentSummary],
    users: &[crate::ports::repository::UserSummary],
) -> RepositoryResult<HashMap<DocumentId, Vec<crate::ports::repository::UserId>>> {
    let live: Vec<&DocumentSummary> = summaries
        .iter()
        .filter(|summary| summary.deleted_at.is_none())
        .collect();
    if live.is_empty() || users.is_empty() {
        return Ok(HashMap::new());
    }
    let principal = AccessPrincipal::authenticated(SubjectId::user(users[0].id), Vec::new());
    let live_owned: Vec<DocumentSummary> = live.iter().copied().cloned().collect();
    let metas: Vec<DocumentMeta> = live_owned
        .iter()
        .map(|summary| DocumentMeta::from_properties(summary.id, &summary.properties))
        .collect();
    let known = KnownDocuments::prefetch(state, &principal, &live_owned, &metas).await?;
    let mut chains: Vec<(DocumentMeta, Vec<DocumentMeta>)> = Vec::with_capacity(metas.len());
    let mut doc_ids = Vec::new();
    let mut seen_docs = HashSet::new();
    let mut folder_keys = Vec::new();
    let mut seen_folders = HashSet::new();
    for meta in metas {
        let chain = known.chain(meta.clone());
        for doc in &chain {
            if seen_docs.insert(doc.id) {
                doc_ids.push(doc.id.to_string());
            }
            if let Some(folder) = doc
                .folder
                .as_deref()
                .and_then(crate::auth::valid_folder_key)
            {
                for segment in AccessControl::folder_chain(&folder) {
                    if seen_folders.insert(segment.clone()) {
                        folder_keys.push(segment);
                    }
                }
            }
        }
        chains.push((meta, chain));
    }
    let (doc_relations, folder_relations, system_relations) = tokio::try_join!(
        state
            .dependencies
            .access_repository
            .list_object_relations_for("document", &doc_ids),
        async {
            if folder_keys.is_empty() {
                Ok(Vec::new())
            } else {
                state
                    .dependencies
                    .access_repository
                    .list_object_relations_for("folder", &folder_keys)
                    .await
            }
        },
        state
            .dependencies
            .access_repository
            .list_object_relations("system", crate::auth::WORKSPACE_SYSTEM),
    )?;
    let all_relations: Vec<crate::auth::AccessRelation> = doc_relations
        .into_iter()
        .chain(folder_relations)
        .chain(system_relations)
        .collect();
    let mut shared_relations: Vec<&crate::auth::AccessRelation> = Vec::new();
    let mut by_user: HashMap<crate::ports::repository::UserId, Vec<&crate::auth::AccessRelation>> =
        HashMap::new();
    for relation in &all_relations {
        if relation.subject_id.is_inherit() || relation.subject_id.is_group() {
            shared_relations.push(relation);
        } else if let Some(uid) = relation.subject_id.user_id() {
            by_user.entry(uid).or_default().push(relation);
        }
    }
    let mut all_chain_metas: Vec<DocumentMeta> = Vec::new();
    let mut seen_chain_ids = HashSet::new();
    for (_, chain) in &chains {
        for doc in chain {
            if seen_chain_ids.insert(doc.id) {
                all_chain_metas.push(doc.clone());
            }
        }
    }
    let mut group_controls: HashMap<Vec<String>, AccessControl> = HashMap::new();
    let mut result: HashMap<DocumentId, Vec<crate::ports::repository::UserId>> =
        HashMap::with_capacity(chains.len());
    for (meta, _) in &chains {
        result.insert(meta.id, Vec::new());
    }
    for user in users {
        let user_principal = if user.groups.is_empty() {
            Principal::authenticated([crate::auth::MEMBER_GROUP])
        } else {
            Principal::authenticated(user.groups.clone())
        };
        if let Some(direct_rels) = by_user.get(&user.id) {
            let mut user_relations: Vec<crate::auth::AccessRelation> = shared_relations
                .iter()
                .filter(|relation| {
                    relation.subject_id.is_inherit()
                        || relation
                            .subject_id
                            .group_name()
                            .is_some_and(|group| user_principal.has_group(group))
                })
                .copied()
                .cloned()
                .collect();
            user_relations.extend(direct_rels.iter().copied().cloned());
            let control = AccessControl::for_principal(
                user_principal,
                user_relations,
                all_chain_metas.clone(),
            );
            for (meta, _) in &chains {
                if control.can_write_document(meta)
                    && let Some(writers) = result.get_mut(&meta.id)
                {
                    writers.push(user.id);
                }
            }
        } else {
            let groups_key = user_principal.groups().to_vec();
            let control = group_controls.entry(groups_key).or_insert_with(|| {
                let user_relations: Vec<crate::auth::AccessRelation> = shared_relations
                    .iter()
                    .filter(|relation| {
                        relation.subject_id.is_inherit()
                            || relation
                                .subject_id
                                .group_name()
                                .is_some_and(|group| user_principal.has_group(group))
                    })
                    .copied()
                    .cloned()
                    .collect();
                AccessControl::for_principal(
                    user_principal,
                    user_relations,
                    all_chain_metas.clone(),
                )
            });
            for (meta, _) in &chains {
                if control.can_write_document(meta)
                    && let Some(writers) = result.get_mut(&meta.id)
                {
                    writers.push(user.id);
                }
            }
        }
    }
    for writers in result.values_mut() {
        writers.sort();
    }
    Ok(result)
}

async fn document_writers_with_principal(
    state: &AppState,
    principal: &AccessPrincipal,
    summary: &DocumentSummary,
) -> RepositoryResult<Vec<crate::ports::repository::UserId>> {
    let users = state.dependencies.user_repository.list_users().await?;
    document_writers_with_users(state, principal, summary, &users).await
}

async fn document_writers_with_users(
    state: &AppState,
    principal: &AccessPrincipal,
    summary: &DocumentSummary,
    users: &[crate::ports::repository::UserSummary],
) -> RepositoryResult<Vec<crate::ports::repository::UserId>> {
    let meta = DocumentMeta::from_properties(summary.id, &summary.properties);
    let known = KnownDocuments::prefetch(
        state,
        principal,
        std::slice::from_ref(summary),
        std::slice::from_ref(&meta),
    )
    .await?;
    let chain = known.chain(meta.clone());
    let doc_ids: Vec<String> = chain.iter().map(|doc| doc.id.to_string()).collect();
    let mut folder_keys = Vec::new();
    let mut seen_folders = HashSet::new();
    for doc in &chain {
        if let Some(folder) = doc
            .folder
            .as_deref()
            .and_then(crate::auth::valid_folder_key)
        {
            for segment in AccessControl::folder_chain(&folder) {
                if seen_folders.insert(segment.clone()) {
                    folder_keys.push(segment);
                }
            }
        }
    }
    let (doc_relations, folder_relations, system_relations) = tokio::try_join!(
        state
            .dependencies
            .access_repository
            .list_object_relations_for("document", &doc_ids),
        async {
            if folder_keys.is_empty() {
                Ok(Vec::new())
            } else {
                state
                    .dependencies
                    .access_repository
                    .list_object_relations_for("folder", &folder_keys)
                    .await
            }
        },
        state
            .dependencies
            .access_repository
            .list_object_relations("system", crate::auth::WORKSPACE_SYSTEM),
    )?;
    let all_relations: Vec<crate::auth::AccessRelation> = doc_relations
        .into_iter()
        .chain(folder_relations)
        .chain(system_relations)
        .collect();
    let mut shared_relations: Vec<&crate::auth::AccessRelation> = Vec::new();
    let mut by_user: HashMap<crate::ports::repository::UserId, Vec<&crate::auth::AccessRelation>> =
        HashMap::new();
    for relation in &all_relations {
        if relation.subject_id.is_inherit() || relation.subject_id.is_group() {
            shared_relations.push(relation);
        } else if let Some(uid) = relation.subject_id.user_id() {
            by_user.entry(uid).or_default().push(relation);
        }
    }
    let mut group_can_write: HashMap<Vec<String>, bool> = HashMap::new();
    let mut writers = Vec::new();
    for user in users {
        let user_principal = if user.groups.is_empty() {
            Principal::authenticated([crate::auth::MEMBER_GROUP])
        } else {
            Principal::authenticated(user.groups.clone())
        };
        let can_write = if let Some(direct_rels) = by_user.get(&user.id) {
            let mut user_relations: Vec<crate::auth::AccessRelation> = shared_relations
                .iter()
                .filter(|relation| {
                    relation.subject_id.is_inherit()
                        || relation
                            .subject_id
                            .group_name()
                            .is_some_and(|group| user_principal.has_group(group))
                })
                .copied()
                .cloned()
                .collect();
            user_relations.extend(direct_rels.iter().copied().cloned());
            let control =
                AccessControl::for_principal(user_principal, user_relations, chain.clone());
            control.can_write_document(&meta)
        } else if let Some(&cached) = group_can_write.get(user_principal.groups()) {
            cached
        } else {
            let groups_key = user_principal.groups().to_vec();
            let user_relations: Vec<crate::auth::AccessRelation> = shared_relations
                .iter()
                .filter(|relation| {
                    relation.subject_id.is_inherit()
                        || relation
                            .subject_id
                            .group_name()
                            .is_some_and(|group| user_principal.has_group(group))
                })
                .copied()
                .cloned()
                .collect();
            let control =
                AccessControl::for_principal(user_principal, user_relations, chain.clone());
            let allowed = control.can_write_document(&meta);
            group_can_write.insert(groups_key, allowed);
            allowed
        };
        if can_write {
            writers.push(user.id);
        }
    }
    writers.sort();
    Ok(writers)
}
#[tracing::instrument(name = "access.filter_documents", skip_all)]
pub(crate) async fn filter_readable_documents_with_relations(
    state: &AppState,
    principal: &AccessPrincipal,
    relations: &[crate::auth::AccessRelation],
    mut documents: Vec<DocumentSummary>,
) -> RepositoryResult<Vec<DocumentSummary>> {
    if documents.is_empty() {
        return Ok(documents);
    }
    let public = principal.is_public();
    if public {
        documents.retain(|document| document.deleted_at.is_none());
        if documents.is_empty() {
            return Ok(documents);
        }
    }
    let mut metas: Vec<DocumentMeta> = documents
        .iter()
        .map(|document| DocumentMeta::from_properties(document.id, &document.properties))
        .collect();
    let present: HashSet<DocumentId> = metas.iter().map(|meta| meta.id).collect();
    let mut missing_roots = Vec::new();
    let mut seen_missing = HashSet::new();
    for meta in &metas {
        if let Some(parent) = parent_id(meta)
            && !present.contains(&parent)
            && seen_missing.insert(parent)
        {
            missing_roots.push(parent);
        }
        for &referrer in meta.blob_referrers() {
            if !present.contains(&referrer) && seen_missing.insert(referrer) {
                missing_roots.push(referrer);
            }
        }
    }
    if !missing_roots.is_empty() {
        let ancestors = state
            .dependencies
            .document_repository
            .get_document_summaries_with_ancestors(&missing_roots, crate::auth::MAX_ANCESTORS)
            .await?;
        for summary in ancestors {
            if public && summary.deleted_at.is_some() {
                continue;
            }
            if !present.contains(&summary.id) {
                metas.push(DocumentMeta::from_properties(
                    summary.id,
                    &summary.properties,
                ));
            }
        }
    }
    let mut effective = relations.to_vec();
    append_inheritance_breaks_for_metas_for_principal(state, principal, &metas, &mut effective)
        .await?;
    let control = AccessControl::for_principal(principal.auth_principal(), effective, metas);
    documents.retain(|document| control.can_read_document_id(document.id));
    Ok(documents)
}
#[cfg(test)]
pub(crate) async fn filter_readable_documents(
    state: &AppState,
    principal: &AccessPrincipal,
    documents: Vec<DocumentSummary>,
) -> RepositoryResult<Vec<DocumentSummary>> {
    let relations = effective_relations(state, principal).await?;
    filter_readable_documents_with_relations(state, principal, &relations, documents).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        adapters::memory::InMemoryDocumentRepository, auth::MAX_ANCESTORS,
        ports::repository::UserId, services::seed::WORKSPACE_FOLDER,
    };
    use serde_json::{Value, json};
    use std::sync::Arc;

    fn parent_of(summary: &DocumentSummary) -> Option<DocumentId> {
        summary
            .properties
            .get("parent")
            .and_then(Value::as_str)
            .and_then(|parent| DocumentId::parse(parent).ok())
    }

    async fn read(state: &AppState, id: DocumentId) -> Option<DocumentSummary> {
        state
            .dependencies
            .document_repository
            .get_document_summary(id)
            .await
            .unwrap()
    }
    async fn walk_parents(
        state: &AppState,
        mut current: DocumentSummary,
        looked_at: &mut Vec<DocumentId>,
        found: &mut Vec<DocumentId>,
    ) {
        for _ in 0..MAX_ANCESTORS {
            let Some(parent) = parent_of(&current) else {
                return;
            };
            if looked_at.contains(&parent) {
                return;
            }
            looked_at.push(parent);
            let Some(summary) = read(state, parent).await else {
                return;
            };
            found.push(parent);
            current = summary;
        }
    }
    async fn walk(state: &AppState, document: &DocumentSummary) -> Vec<DocumentId> {
        let mut looked_at = vec![document.id];
        let mut found = vec![document.id];
        walk_parents(state, document.clone(), &mut looked_at, &mut found).await;
        let referrers = DocumentMeta::from_properties(document.id, &document.properties)
            .blob_referrers()
            .to_vec();
        for referrer in referrers {
            if looked_at.contains(&referrer) {
                continue;
            }
            looked_at.push(referrer);
            let Some(summary) = read(state, referrer).await else {
                continue;
            };
            found.push(referrer);
            walk_parents(state, summary, &mut looked_at, &mut found).await;
        }
        found
    }

    async fn create(state: &AppState, id: DocumentId, properties: Value) -> DocumentSummary {
        state
            .dependencies
            .document_repository
            .create_document_with_id(id, &properties)
            .await
            .unwrap()
    }

    fn under(parent: DocumentId) -> Value {
        json!({ "content_type": "page", "parent": parent })
    }
    #[tokio::test]
    async fn batched_access_contexts_match_reading_each_document_alone() {
        let documents = Arc::new(InMemoryDocumentRepository::default());
        let state = super::super::tests::test_state_with(documents.clone());
        let state = state.as_ref();

        let root = DocumentId::new();
        let (p1, p2) = (DocumentId::new(), DocumentId::new());
        let mut all = vec![
            create(
                state,
                root,
                json!({ "content_type": "page", "folder": WORKSPACE_FOLDER }),
            )
            .await,
            create(state, p1, under(root)).await,
            create(state, p2, under(p1)).await,
        ];
        let mut entries = Vec::new();
        for _ in 0..4 {
            let entry = create(state, DocumentId::new(), under(p2)).await;
            entries.push(entry.id);
            all.push(entry);
        }
        let (x, y) = (DocumentId::new(), DocumentId::new());
        all.push(create(state, x, under(p2)).await);
        all.push(create(state, y, under(p1)).await);
        let deep: Vec<DocumentId> = (0..=30).map(|_| DocumentId::new()).collect();
        all.push(create(state, deep[0], json!({ "content_type": "page" })).await);
        for pair in deep.windows(2) {
            all.push(create(state, pair[1], under(pair[0])).await);
        }
        let (c1, c2) = (DocumentId::new(), DocumentId::new());
        all.push(create(state, c1, under(c2)).await);
        all.push(create(state, c2, under(c1)).await);
        let orphan = DocumentId::new();
        all.push(create(state, orphan, under(DocumentId::new())).await);
        let unreadable = DocumentId::new();
        all.push(
            create(
                state,
                unreadable,
                json!({ "content_type": "page", "parent": "not-a-document" }),
            )
            .await,
        );
        let blob = DocumentId::new();
        all.push(
            create(
                state,
                blob,
                json!({
                    "content_type": "blob",
                    "referrers": [x, y, p1, DocumentId::new(), blob, deep[30]],
                }),
            )
            .await,
        );
        let meeting = DocumentId::new();
        all.push(
            create(
                state,
                meeting,
                json!({ "content_type": "blob", "referrers": [deep[10], deep[30]] }),
            )
            .await,
        );
        let placed = DocumentId::new();
        all.push(
            create(
                state,
                placed,
                json!({ "content_type": "blob", "parent": p2, "referrers": [entries[0], x] }),
            )
            .await,
        );

        let principal = AccessPrincipal::authenticated(
            SubjectId::user(UserId::new()),
            vec![crate::auth::MEMBER_GROUP.to_string()],
        );
        for (object, relation) in [(p2, "editor"), (deep[8], "viewer"), (x, "viewer")] {
            state
                .dependencies
                .access_repository
                .set_relation(
                    &principal.subject_id,
                    "document",
                    &object.to_string(),
                    relation,
                )
                .await
                .unwrap();
        }
        let before = documents.summary_reads();
        let (control, contexts) = document_access_contexts(state, &principal, &all)
            .await
            .unwrap();
        assert!(
            documents.summary_reads() - before <= MAX_ANCESTORS + 1,
            "{} summary reads",
            documents.summary_reads() - before
        );
        assert_eq!(contexts.len(), all.len());
        let mut chains = HashMap::new();
        let mut decisions = HashSet::new();
        for (summary, metas) in all.iter().zip(&contexts) {
            let ids: Vec<DocumentId> = metas.iter().map(|meta| meta.id).collect();
            assert_eq!(ids, walk(state, summary).await, "{}", summary.id);
            for meta in metas {
                let stored = read(state, meta.id).await.unwrap();
                assert_eq!(
                    serde_json::to_value(meta).unwrap(),
                    serde_json::to_value(DocumentMeta::from_properties(
                        stored.id,
                        &stored.properties
                    ))
                    .unwrap()
                );
            }
            let (alone_control, alone) = document_access_context(state, &principal, summary)
                .await
                .unwrap();
            assert_eq!(
                alone.iter().map(|meta| meta.id).collect::<Vec<_>>(),
                ids,
                "{}",
                summary.id
            );
            let decision = control.document_access(&metas[0]);
            assert_eq!(
                decision,
                alone_control.document_access(&alone[0]),
                "{}",
                summary.id
            );
            decisions.insert(format!("{decision:?}"));
            chains.insert(summary.id, ids);
        }
        assert_eq!(decisions.len(), 3, "{decisions:?}");
        assert_eq!(chains[&entries[0]], [entries[0], p2, p1, root]);
        let mut expected = vec![deep[30]];
        expected.extend((5..30).rev().map(|index| deep[index]));
        assert_eq!(chains[&deep[30]], expected);
        assert_eq!(chains[&c1], [c1, c2]);
        assert_eq!(chains[&orphan], [orphan]);
        assert_eq!(chains[&unreadable], [unreadable]);
        let mut expected = vec![blob, x, p2, p1, root, y, deep[30]];
        expected.extend((5..30).rev().map(|index| deep[index]));
        assert_eq!(chains[&blob], expected);
        let mut expected = vec![meeting, deep[10]];
        expected.extend((0..10).rev().map(|index| deep[index]));
        expected.push(deep[30]);
        expected.extend((11..30).rev().map(|index| deep[index]));
        assert_eq!(chains[&meeting], expected);
        assert_eq!(chains[&placed], [placed, p2, p1, root, entries[0], x]);
    }

    #[tokio::test]
    async fn document_writers_accounts_for_roles_groups_overrides_and_inheritance() {
        let documents = Arc::new(InMemoryDocumentRepository::default());
        let state = super::super::tests::test_state_with(documents);
        let state = state.as_ref();

        let mk_user = |name: &str, groups: &[&str]| {
            crate::ports::repository::User::new(name.to_string(), "hash".to_string())
                .with_groups(groups)
        };
        let admin = mk_user("admin", &[ADMIN_GROUP]);
        let owner = mk_user("owner", &[crate::auth::MEMBER_GROUP]);
        let direct_editor = mk_user("editor", &[crate::auth::MEMBER_GROUP]);
        let group_editor = mk_user("group_editor", &[crate::auth::MEMBER_GROUP, "chores"]);
        let blocked_group_member =
            mk_user("blocked_member", &[crate::auth::MEMBER_GROUP, "chores"]);
        let viewer = mk_user("viewer", &[crate::auth::MEMBER_GROUP]);
        let outsider = mk_user("outsider", &[crate::auth::MEMBER_GROUP]);

        for user in [
            &admin,
            &owner,
            &direct_editor,
            &group_editor,
            &blocked_group_member,
            &viewer,
            &outsider,
        ] {
            state
                .dependencies
                .user_repository
                .create_user(user)
                .await
                .unwrap();
        }

        let subfolder = format!("{WORKSPACE_FOLDER}/{}", DocumentId::new());
        let page = create(
            state,
            DocumentId::new(),
            json!({ "content_type": "page", "folder": subfolder }),
        )
        .await;

        let access = &state.dependencies.access_repository;
        access
            .set_relation(
                &SubjectId::group(ADMIN_GROUP),
                "system",
                crate::auth::WORKSPACE_SYSTEM,
                "admin",
            )
            .await
            .unwrap();
        access
            .set_relation(
                &SubjectId::user(owner.id),
                "document",
                &page.id.to_string(),
                "owner",
            )
            .await
            .unwrap();
        access
            .set_relation(
                &SubjectId::user(direct_editor.id),
                "document",
                &page.id.to_string(),
                "editor",
            )
            .await
            .unwrap();
        access
            .set_relation(&SubjectId::group("chores"), "folder", &subfolder, "editor")
            .await
            .unwrap();
        access
            .set_relation(
                &SubjectId::user(blocked_group_member.id),
                "document",
                &page.id.to_string(),
                "viewer",
            )
            .await
            .unwrap();
        access
            .set_relation(
                &SubjectId::user(viewer.id),
                "document",
                &page.id.to_string(),
                "viewer",
            )
            .await
            .unwrap();

        let viewer_principal =
            AccessPrincipal::authenticated(SubjectId::user(viewer.id), viewer.groups.clone());
        let writers = document_writers(state, &viewer_principal, page.id)
            .await
            .unwrap()
            .expect("viewer can read page and inspect writers");
        let mut expected = vec![admin.id, owner.id, direct_editor.id, group_editor.id];
        expected.sort();
        assert_eq!(writers, expected);

        let outsider_principal =
            AccessPrincipal::authenticated(SubjectId::user(outsider.id), outsider.groups.clone());
        assert_eq!(
            document_writers(state, &outsider_principal, page.id)
                .await
                .unwrap(),
            None
        );

        access
            .set_relation(
                &SubjectId::inherit(),
                "document",
                &page.id.to_string(),
                "none",
            )
            .await
            .unwrap();
        let owner_principal =
            AccessPrincipal::authenticated(SubjectId::user(owner.id), owner.groups.clone());
        let isolated_writers = document_writers(state, &owner_principal, page.id)
            .await
            .unwrap()
            .unwrap();
        let mut expected_isolated = vec![owner.id, direct_editor.id];
        expected_isolated.sort();
        assert_eq!(isolated_writers, expected_isolated);

        state
            .dependencies
            .document_repository
            .delete_document(page.id, owner.id)
            .await
            .unwrap();
        assert_eq!(
            document_writers(state, &owner_principal, page.id)
                .await
                .unwrap(),
            Some(Vec::new())
        );
    }

    #[tokio::test]
    async fn relations_memo_coalesces_document_access_and_clears_on_invalidate() {
        let documents = Arc::new(InMemoryDocumentRepository::default());
        let state = super::super::tests::test_state_with(documents.clone());
        let state = state.as_ref();

        let page = create(
            state,
            DocumentId::new(),
            json!({ "content_type": "page", "folder": WORKSPACE_FOLDER }),
        )
        .await;
        let user_id = UserId::new();
        let principal = AccessPrincipal::authenticated(
            SubjectId::user(user_id),
            vec![crate::auth::MEMBER_GROUP.to_string()],
        )
        .with_relations_memo();
        state
            .dependencies
            .access_repository
            .set_relation(
                &principal.subject_id,
                "document",
                &page.id.to_string(),
                "owner",
            )
            .await
            .unwrap();

        let before = documents.summary_reads();
        let (first, second, third) = tokio::try_join!(
            document_with_access(state, &principal, page.id),
            document_with_access(state, &principal, page.id),
            document_access_by_id(state, &principal, page.id),
        )
        .unwrap();
        assert_eq!(documents.summary_reads() - before, 1);
        assert_eq!(first.unwrap().1, AccessLevel::Write);
        assert_eq!(second.unwrap().1, AccessLevel::Write);
        assert_eq!(third, Some(AccessLevel::Write));

        assert!(
            can_manage_relations(state, &principal, "document", &page.id.to_string())
                .await
                .unwrap()
        );

        state
            .dependencies
            .document_repository
            .delete_document(page.id, user_id)
            .await
            .unwrap();
        principal.invalidate_relations();

        let after_delete = document_with_access(state, &principal, page.id)
            .await
            .unwrap()
            .unwrap();
        assert!(after_delete.0.deleted_at.is_some());
        assert_eq!(after_delete.1, AccessLevel::Read);
    }
}
