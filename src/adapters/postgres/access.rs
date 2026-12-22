use std::{
    collections::{HashMap, HashSet},
    sync::{
        Mutex, PoisonError,
        atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering},
    },
};

use sqlx::postgres::PgRow;

use super::{
    PostgresRepository, column, commit_transaction, rollback_transaction,
    rows::access_relation_from_row,
};
use crate::ports::repository::{
    AccessRelation, AccessRepository, ClearOwnerOutcome, DeleteRelationOutcome, DocumentId,
    RepositoryError, RepositoryResult, SubjectId, UserId,
    access::{BatchRelationChange, BatchRelationOutcome},
};

const MAX_CACHE_ENTRIES: usize = 256;

enum CacheLookup<T> {
    Miss,
    Hit(T),
}

type ObjectKey = (String, String);
type GetRelationKey = (String, String, String);
type HasRelationKey = (Vec<String>, String, String, String);

struct AllInheritanceBreaks {
    folder_breaks: Vec<AccessRelation>,
    folder_break_map: HashMap<String, AccessRelation>,
    doc_breaks: HashMap<DocumentId, AccessRelation>,
}

impl AllInheritanceBreaks {
    fn from_relations(relations: Vec<AccessRelation>) -> Self {
        let mut folder_breaks = Vec::new();
        let mut folder_break_map = HashMap::new();
        let mut doc_breaks = HashMap::new();
        for relation in relations {
            if relation.object_type == crate::auth::object::FOLDER {
                folder_break_map.insert(relation.object_id.as_str().to_string(), relation.clone());
                folder_breaks.push(relation);
            } else if relation.object_type == crate::auth::object::DOCUMENT
                && let Ok(doc_id) = DocumentId::parse(relation.object_id.as_str())
            {
                doc_breaks.insert(doc_id, relation);
            }
        }
        Self {
            folder_breaks,
            folder_break_map,
            doc_breaks,
        }
    }

    fn matching(&self, document_ids: &[DocumentId], folder_keys: &[String]) -> Vec<AccessRelation> {
        let mut matched = Vec::new();
        if !self.doc_breaks.is_empty() && !document_ids.is_empty() {
            let mut seen_docs = HashSet::new();
            for &id in document_ids {
                if let Some(relation) = self.doc_breaks.get(&id)
                    && seen_docs.insert(id)
                {
                    matched.push(relation.clone());
                }
            }
        }
        if !self.folder_break_map.is_empty() && !folder_keys.is_empty() {
            let mut seen_folders = HashSet::new();
            for folder in folder_keys {
                if let Some(relation) = self.folder_break_map.get(folder)
                    && seen_folders.insert(folder.as_str())
                {
                    matched.push(relation.clone());
                }
            }
        }
        matched.sort_by(|left, right| {
            left.object_type
                .cmp(&right.object_type)
                .then_with(|| left.object_id.as_str().cmp(right.object_id.as_str()))
        });
        matched
    }
}

#[derive(Default)]
struct AccessCacheInner {
    generation: i64,
    subjects_relations: HashMap<Vec<String>, Vec<AccessRelation>>,
    all_inherit_breaks: Option<AllInheritanceBreaks>,
    object_relations: HashMap<ObjectKey, Vec<AccessRelation>>,
    has_relation: HashMap<HasRelationKey, bool>,
    get_relation: HashMap<GetRelationKey, Option<String>>,
}

impl AccessCacheInner {
    fn clear_entries(&mut self) {
        self.subjects_relations.clear();
        self.all_inherit_breaks = None;
        self.object_relations.clear();
        self.has_relation.clear();
        self.get_relation.clear();
    }

    fn advance_generation(&mut self, generation: i64) {
        if generation > self.generation {
            self.generation = generation;
            self.clear_entries();
        }
    }
}

#[derive(Default)]
pub(super) struct AccessCache {
    inner: Mutex<AccessCacheInner>,
    cached_generation: AtomicI64,
    listener_connected: AtomicBool,
    local_write_seq: AtomicU64,
    synced_write_seq: AtomicU64,
}

impl AccessCache {
    fn lock_inner(&self) -> std::sync::MutexGuard<'_, AccessCacheInner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(super) fn try_cached_generation(&self) -> Option<i64> {
        if !self.listener_connected.load(Ordering::Acquire) {
            return None;
        }
        let local_seq = self.local_write_seq.load(Ordering::Acquire);
        if self.synced_write_seq.load(Ordering::Acquire) < local_seq {
            return None;
        }
        let generation = self.cached_generation.load(Ordering::Acquire);
        (generation > 0).then_some(generation)
    }

    pub(super) fn begin_generation_sync(&self) -> u64 {
        self.local_write_seq.load(Ordering::Acquire)
    }

    pub(super) fn finish_generation_sync(&self, observed_seq: u64, generation: i64) {
        self.observe_generation(generation);
        self.synced_write_seq
            .fetch_max(observed_seq, Ordering::AcqRel);
    }

    pub(super) fn observe_generation(&self, generation: i64) -> bool {
        if generation <= 0 {
            return false;
        }
        let previous = self
            .cached_generation
            .fetch_max(generation, Ordering::AcqRel);
        if generation > previous {
            let mut inner = self.lock_inner();
            inner.advance_generation(generation);
            true
        } else {
            false
        }
    }

    pub(super) fn set_listener_connected(&self, connected: bool) {
        self.listener_connected.store(connected, Ordering::Release);
        if !connected {
            let mut inner = self.lock_inner();
            inner.clear_entries();
        }
    }

    pub(super) fn note_local_access_change(&self) {
        self.local_write_seq.fetch_add(1, Ordering::AcqRel);
        let mut inner = self.lock_inner();
        inner.clear_entries();
    }

    fn get_subjects_relations(
        &self,
        generation: i64,
        subjects: &[String],
    ) -> Option<Vec<AccessRelation>> {
        let mut inner = self.lock_inner();
        inner.advance_generation(generation);
        if inner.generation != generation {
            return None;
        }
        inner.subjects_relations.get(subjects).cloned()
    }

    fn insert_subjects_relations(
        &self,
        generation: i64,
        subjects: Vec<String>,
        relations: Vec<AccessRelation>,
    ) {
        let mut inner = self.lock_inner();
        if generation < inner.generation {
            return;
        }
        inner.advance_generation(generation);
        if inner.subjects_relations.len() < MAX_CACHE_ENTRIES
            || inner.subjects_relations.contains_key(&subjects)
        {
            inner.subjects_relations.insert(subjects, relations);
        }
    }

    fn get_folder_inheritance_breaks(&self, generation: i64) -> Option<Vec<AccessRelation>> {
        let mut inner = self.lock_inner();
        inner.advance_generation(generation);
        if inner.generation != generation {
            return None;
        }
        inner
            .all_inherit_breaks
            .as_ref()
            .map(|breaks| breaks.folder_breaks.clone())
    }

    fn get_matching_inheritance_breaks(
        &self,
        generation: i64,
        document_ids: &[DocumentId],
        folder_keys: &[String],
    ) -> Option<Vec<AccessRelation>> {
        let mut inner = self.lock_inner();
        inner.advance_generation(generation);
        if inner.generation != generation {
            return None;
        }
        inner
            .all_inherit_breaks
            .as_ref()
            .map(|breaks| breaks.matching(document_ids, folder_keys))
    }

    fn insert_all_inheritance_breaks(&self, generation: i64, breaks: AllInheritanceBreaks) {
        let mut inner = self.lock_inner();
        if generation < inner.generation {
            return;
        }
        inner.advance_generation(generation);
        inner.all_inherit_breaks = Some(breaks);
    }

    fn get_object_relations(
        &self,
        generation: i64,
        object_type: &str,
        object_id: &str,
    ) -> Option<Vec<AccessRelation>> {
        let mut inner = self.lock_inner();
        inner.advance_generation(generation);
        if inner.generation != generation {
            return None;
        }
        inner
            .object_relations
            .get(&(object_type.to_string(), object_id.to_string()))
            .cloned()
    }

    fn get_object_relations_batch(
        &self,
        generation: i64,
        object_type: &str,
        unique_ids: &[String],
    ) -> (Vec<AccessRelation>, Vec<String>) {
        let mut inner = self.lock_inner();
        inner.advance_generation(generation);
        if inner.generation != generation {
            return (Vec::new(), unique_ids.to_vec());
        }
        let mut hits = Vec::new();
        let mut missing = Vec::new();
        for id in unique_ids {
            if let Some(relations) = inner
                .object_relations
                .get(&(object_type.to_string(), id.clone()))
            {
                hits.extend(relations.iter().cloned());
            } else {
                missing.push(id.clone());
            }
        }
        (hits, missing)
    }

    fn insert_object_relations_batch(
        &self,
        generation: i64,
        object_type: &str,
        queried_ids: &[String],
        relations: &[AccessRelation],
    ) {
        let mut inner = self.lock_inner();
        if generation < inner.generation {
            return;
        }
        inner.advance_generation(generation);
        let mut grouped: HashMap<&str, Vec<AccessRelation>> =
            HashMap::with_capacity(queried_ids.len());
        for relation in relations {
            grouped
                .entry(relation.object_id.as_str())
                .or_default()
                .push(relation.clone());
        }
        for id in queried_ids {
            let key = (object_type.to_string(), id.clone());
            if inner.object_relations.len() < MAX_CACHE_ENTRIES
                || inner.object_relations.contains_key(&key)
            {
                let entries = grouped.remove(id.as_str()).unwrap_or_default();
                inner.object_relations.insert(key, entries);
            }
        }
    }

    fn get_relation(
        &self,
        generation: i64,
        subject_id: &str,
        object_type: &str,
        object_id: &str,
    ) -> CacheLookup<Option<String>> {
        let mut inner = self.lock_inner();
        inner.advance_generation(generation);
        if inner.generation != generation {
            return CacheLookup::Miss;
        }
        match inner.get_relation.get(&(
            subject_id.to_string(),
            object_type.to_string(),
            object_id.to_string(),
        )) {
            Some(value) => CacheLookup::Hit(value.clone()),
            None => CacheLookup::Miss,
        }
    }

    fn insert_relation(
        &self,
        generation: i64,
        subject_id: &str,
        object_type: &str,
        object_id: &str,
        relation: Option<String>,
    ) {
        let mut inner = self.lock_inner();
        if generation < inner.generation {
            return;
        }
        inner.advance_generation(generation);
        let key = (
            subject_id.to_string(),
            object_type.to_string(),
            object_id.to_string(),
        );
        if inner.get_relation.len() < MAX_CACHE_ENTRIES || inner.get_relation.contains_key(&key) {
            inner.get_relation.insert(key, relation);
        }
    }

    fn get_has_relation(
        &self,
        generation: i64,
        subjects: &[String],
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> Option<bool> {
        let mut inner = self.lock_inner();
        inner.advance_generation(generation);
        if inner.generation != generation {
            return None;
        }
        inner
            .has_relation
            .get(&(
                subjects.to_vec(),
                object_type.to_string(),
                object_id.to_string(),
                relation.to_string(),
            ))
            .copied()
    }

    fn insert_has_relation(
        &self,
        generation: i64,
        subjects: Vec<String>,
        object_type: &str,
        object_id: &str,
        relation: &str,
        matched: bool,
    ) {
        let mut inner = self.lock_inner();
        if generation < inner.generation {
            return;
        }
        inner.advance_generation(generation);
        let key = (
            subjects,
            object_type.to_string(),
            object_id.to_string(),
            relation.to_string(),
        );
        if inner.has_relation.len() < MAX_CACHE_ENTRIES || inner.has_relation.contains_key(&key) {
            inner.has_relation.insert(key, matched);
        }
    }
}

fn canonical_subjects(subject_ids: &[SubjectId]) -> Vec<String> {
    let mut subjects: Vec<String> = subject_ids
        .iter()
        .map(|subject| subject.as_str().to_string())
        .collect();
    subjects.sort_unstable();
    subjects.dedup();
    subjects
}

fn decode_snapshot_relations(rows: &[PgRow]) -> RepositoryResult<(i64, Vec<AccessRelation>)> {
    let Some(first) = rows.first() else {
        return Ok((0, Vec::new()));
    };
    let generation: i64 = column(first, "generation")?;
    let mut relations = Vec::with_capacity(rows.len());
    for row in rows {
        if column::<Option<String>>(row, "subject_id")?.is_some() {
            relations.push(access_relation_from_row(row)?);
        }
    }
    Ok((generation, relations))
}

impl PostgresRepository {
    async fn fetch_permission_generation_from_db(&self) -> RepositoryResult<i64> {
        let observed_seq = self.access_cache.begin_generation_sync();
        let generation = sqlx::query_scalar::<_, i64>(
            "SELECT generation FROM access_generation WHERE id = TRUE",
        )
        .fetch_one(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to load permission generation",
        ))?;
        self.access_cache
            .finish_generation_sync(observed_seq, generation);
        Ok(generation)
    }

    async fn load_all_inheritance_breaks_snapshot(&self) -> RepositoryResult<AllInheritanceBreaks> {
        let rows = sqlx::query(
            "WITH g AS (SELECT generation FROM access_generation WHERE id = TRUE) \
             SELECT g.generation, r.subject_id, r.object_type, r.object_id, r.relation \
             FROM g \
             LEFT JOIN access_relations r \
               ON r.subject_id = $1 AND r.relation = 'none' \
             ORDER BY r.object_type, r.object_id",
        )
        .bind(SubjectId::INHERIT)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage(
            "Failed to list inheritance breaks",
        ))?;
        let (generation, relations) = decode_snapshot_relations(&rows)?;
        Ok(AllInheritanceBreaks::from_relations({
            let breaks = AllInheritanceBreaks::from_relations(relations.clone());
            self.access_cache
                .insert_all_inheritance_breaks(generation, breaks);
            relations
        }))
    }

    async fn fetch_object_relations_for_snapshot(
        &self,
        object_type: &str,
        object_ids: &[String],
    ) -> RepositoryResult<(i64, Vec<AccessRelation>)> {
        let rows = sqlx::query(
            "WITH g AS (SELECT generation FROM access_generation WHERE id = TRUE) \
             SELECT g.generation, r.subject_id, r.object_type, r.object_id, r.relation \
             FROM g \
             LEFT JOIN access_relations r \
               ON r.object_type = $1 AND r.object_id = ANY($2) \
             ORDER BY r.object_id ASC, r.subject_id ASC",
        )
        .bind(object_type)
        .bind(object_ids)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list access relations"))?;
        decode_snapshot_relations(&rows)
    }
}

#[async_trait::async_trait]
impl AccessRepository for PostgresRepository {
    fn enforces_write_generation_fence(&self) -> bool {
        true
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn permission_generation(&self) -> RepositoryResult<i64> {
        if let Some(generation) = self.access_cache.try_cached_generation() {
            return Ok(generation);
        }
        self.fetch_permission_generation_from_db().await
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_object_relations(
        &self,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<Vec<AccessRelation>> {
        let generation = self.permission_generation().await?;
        if let Some(cached) =
            self.access_cache
                .get_object_relations(generation, object_type, object_id)
        {
            return Ok(cached);
        }
        let rows = sqlx::query(
            "WITH g AS (SELECT generation FROM access_generation WHERE id = TRUE) \
             SELECT g.generation, r.subject_id, r.object_type, r.object_id, r.relation \
             FROM g \
             LEFT JOIN access_relations r \
               ON r.object_type = $1 AND r.object_id = $2 \
             ORDER BY r.subject_id ASC",
        )
        .bind(object_type)
        .bind(object_id)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list access relations"))?;
        let (snapshot_gen, relations) = decode_snapshot_relations(&rows)?;
        let queried = [object_id.to_string()];
        self.access_cache.insert_object_relations_batch(
            snapshot_gen,
            object_type,
            &queried,
            &relations,
        );
        Ok(relations)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_object_relations_for(
        &self,
        object_type: &str,
        object_ids: &[String],
    ) -> RepositoryResult<Vec<AccessRelation>> {
        if object_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut unique_ids = Vec::with_capacity(object_ids.len());
        let mut seen = HashSet::with_capacity(object_ids.len());
        for id in object_ids {
            if seen.insert(id.as_str()) {
                unique_ids.push(id.clone());
            }
        }
        let generation = self.permission_generation().await?;
        let (mut hits, missing) =
            self.access_cache
                .get_object_relations_batch(generation, object_type, &unique_ids);
        if missing.is_empty() {
            hits.sort_by(|left, right| {
                left.object_id
                    .as_str()
                    .cmp(right.object_id.as_str())
                    .then_with(|| left.subject_id.as_str().cmp(right.subject_id.as_str()))
            });
            return Ok(hits);
        }
        let had_hits = missing.len() < unique_ids.len();
        let (snapshot_gen, fetched) = self
            .fetch_object_relations_for_snapshot(object_type, &missing)
            .await?;
        self.access_cache.insert_object_relations_batch(
            snapshot_gen,
            object_type,
            &missing,
            &fetched,
        );
        if had_hits && snapshot_gen != generation {
            let (fresh_gen, all_relations) = self
                .fetch_object_relations_for_snapshot(object_type, &unique_ids)
                .await?;
            self.access_cache.insert_object_relations_batch(
                fresh_gen,
                object_type,
                &unique_ids,
                &all_relations,
            );
            return Ok(all_relations);
        }
        if !had_hits {
            return Ok(fetched);
        }
        hits.extend(fetched);
        hits.sort_by(|left, right| {
            left.object_id
                .as_str()
                .cmp(right.object_id.as_str())
                .then_with(|| left.subject_id.as_str().cmp(right.subject_id.as_str()))
        });
        Ok(hits)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_subject_relations(
        &self,
        subject_id: &SubjectId,
    ) -> RepositoryResult<Vec<AccessRelation>> {
        self.list_subjects_relations(std::slice::from_ref(subject_id))
            .await
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_subjects_relations(
        &self,
        subject_ids: &[SubjectId],
    ) -> RepositoryResult<Vec<AccessRelation>> {
        if subject_ids.is_empty() {
            return Ok(Vec::new());
        }
        let subjects = canonical_subjects(subject_ids);
        let generation = self.permission_generation().await?;
        if let Some(cached) = self
            .access_cache
            .get_subjects_relations(generation, &subjects)
        {
            return Ok(cached);
        }
        let rows = sqlx::query(
            "WITH g AS (SELECT generation FROM access_generation WHERE id = TRUE) \
             SELECT g.generation, r.subject_id, r.object_type, r.object_id, r.relation \
             FROM g \
             LEFT JOIN access_relations r ON r.subject_id = ANY($1) \
             ORDER BY r.subject_id, r.object_type, r.object_id",
        )
        .bind(&subjects)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list access relations"))?;
        let (snapshot_gen, relations) = decode_snapshot_relations(&rows)?;
        self.access_cache
            .insert_subjects_relations(snapshot_gen, subjects, relations.clone());
        Ok(relations)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_inheritance_breaks(
        &self,
        document_ids: &[DocumentId],
        folder_keys: &[String],
    ) -> RepositoryResult<Vec<AccessRelation>> {
        if document_ids.is_empty() && folder_keys.is_empty() {
            return Ok(Vec::new());
        }
        let generation = self.permission_generation().await?;
        if let Some(cached) =
            self.access_cache
                .get_matching_inheritance_breaks(generation, document_ids, folder_keys)
        {
            return Ok(cached);
        }
        let breaks = self.load_all_inheritance_breaks_snapshot().await?;
        Ok(breaks.matching(document_ids, folder_keys))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_folder_inheritance_breaks(&self) -> RepositoryResult<Vec<AccessRelation>> {
        let generation = self.permission_generation().await?;
        if let Some(cached) = self.access_cache.get_folder_inheritance_breaks(generation) {
            return Ok(cached);
        }
        let breaks = self.load_all_inheritance_breaks_snapshot().await?;
        Ok(breaks.folder_breaks)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn get_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<Option<String>> {
        let generation = self.permission_generation().await?;
        if let CacheLookup::Hit(cached) =
            self.access_cache
                .get_relation(generation, subject_id.as_str(), object_type, object_id)
        {
            return Ok(cached);
        }
        let row = sqlx::query(
            "WITH g AS (SELECT generation FROM access_generation WHERE id = TRUE) \
             SELECT g.generation, r.relation \
             FROM g \
             LEFT JOIN access_relations r \
               ON r.subject_id = $1 AND r.object_type = $2 AND r.object_id = $3",
        )
        .bind(subject_id.as_str())
        .bind(object_type)
        .bind(object_id)
        .fetch_one(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to load access relation"))?;
        let snapshot_gen: i64 = column(&row, "generation")?;
        let relation: Option<String> = column(&row, "relation")?;
        self.access_cache.insert_relation(
            snapshot_gen,
            subject_id.as_str(),
            object_type,
            object_id,
            relation.clone(),
        );
        Ok(relation)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn has_relation(
        &self,
        subject_ids: &[SubjectId],
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> RepositoryResult<bool> {
        if subject_ids.is_empty() {
            return Ok(false);
        }
        let subjects = canonical_subjects(subject_ids);
        let generation = self.permission_generation().await?;
        if let Some(cached) = self.access_cache.get_has_relation(
            generation,
            &subjects,
            object_type,
            object_id,
            relation,
        ) {
            return Ok(cached);
        }
        let row = sqlx::query(
            "WITH g AS (SELECT generation FROM access_generation WHERE id = TRUE) \
             SELECT g.generation, EXISTS ( \
                 SELECT 1 FROM access_relations \
                 WHERE subject_id = ANY($1) \
                   AND object_type = $2 \
                   AND object_id = $3 \
                   AND relation = $4 \
             ) AS matched \
             FROM g",
        )
        .bind(&subjects)
        .bind(object_type)
        .bind(object_id)
        .bind(relation)
        .fetch_one(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to check access relation"))?;
        let snapshot_gen: i64 = column(&row, "generation")?;
        let matched: bool = column(&row, "matched")?;
        self.access_cache.insert_has_relation(
            snapshot_gen,
            subjects,
            object_type,
            object_id,
            relation,
            matched,
        );
        Ok(matched)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn list_workspace_member_ids(
        &self,
        workspace_folder: &str,
    ) -> RepositoryResult<Vec<UserId>> {
        let rows = sqlx::query(
            "SELECT DISTINCT subject_id FROM access_relations \
             WHERE object_type = 'folder' \
               AND (object_id = $1 OR object_id LIKE $1 || '/%') \
               AND subject_id <> '*' \
               AND subject_id <> 'inherit' \
               AND subject_id NOT LIKE 'group:%' \
               AND relation IN ('owner', 'viewer', 'editor') \
             ORDER BY subject_id ASC",
        )
        .bind(workspace_folder)
        .fetch_all(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to list workspace members"))?;
        rows.into_iter()
            .map(|row| {
                let value: String = column(&row, "subject_id")?;
                UserId::parse(&value)
                    .map_err(RepositoryError::corrupt("Invalid workspace member id"))
            })
            .collect()
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn set_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> RepositoryResult<()> {
        sqlx::query(
            "INSERT INTO access_relations (subject_id, object_type, object_id, relation) \
             VALUES ($1, $2, $3, $4) \
             ON CONFLICT (subject_id, object_type, object_id) \
             DO UPDATE SET relation = EXCLUDED.relation",
        )
        .bind(subject_id.as_str())
        .bind(object_type)
        .bind(object_id)
        .bind(relation)
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to set access relation"))?;
        self.access_cache.note_local_access_change();
        Ok(())
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn set_non_owner_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
        relation: &str,
    ) -> RepositoryResult<bool> {
        let result = sqlx::query(
            "INSERT INTO access_relations (subject_id, object_type, object_id, relation) \
             VALUES ($1, $2, $3, $4) \
             ON CONFLICT (subject_id, object_type, object_id) \
             DO UPDATE SET relation = EXCLUDED.relation \
             WHERE access_relations.relation <> 'owner'",
        )
        .bind(subject_id.as_str())
        .bind(object_type)
        .bind(object_id)
        .bind(relation)
        .execute(&self.pool)
        .await
        .map_err(RepositoryError::storage("Failed to set access relation"))?;
        let updated = result.rows_affected() > 0;
        if updated {
            self.access_cache.note_local_access_change();
        }
        Ok(updated)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn transfer_owner(
        &self,
        object_type: &str,
        object_id: &str,
        subject_id: &SubjectId,
    ) -> RepositoryResult<Vec<SubjectId>> {
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage("Failed to start owner transfer"))?;
        let previous_rows = sqlx::query_scalar::<_, String>(
            "DELETE FROM access_relations \
             WHERE object_type = $1 AND object_id = $2 AND relation = 'owner' \
             RETURNING subject_id",
        )
        .bind(object_type)
        .bind(object_id)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to clear previous owner"))?;
        let previous = previous_rows
            .into_iter()
            .map(|value| {
                SubjectId::parse(&value)
                    .map_err(RepositoryError::corrupt("Invalid access subject id"))
            })
            .collect::<RepositoryResult<Vec<_>>>()?;
        sqlx::query(
            "INSERT INTO access_relations (subject_id, object_type, object_id, relation) \
             VALUES ($1, $2, $3, 'owner') \
             ON CONFLICT (subject_id, object_type, object_id) \
             DO UPDATE SET relation = 'owner'",
        )
        .bind(subject_id.as_str())
        .bind(object_type)
        .bind(object_id)
        .execute(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to set the new owner"))?;
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage("Failed to commit owner transfer"))?;
        self.access_cache.note_local_access_change();
        Ok(previous)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn clear_owner(
        &self,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<ClearOwnerOutcome> {
        let mut transaction = self
            .pool
            .begin()
            .await
            .map_err(RepositoryError::storage("Failed to start owner clear"))?;
        let isolated = sqlx::query_scalar::<_, String>(
            "SELECT relation FROM access_relations \
             WHERE subject_id = $1 AND object_type = $2 AND object_id = $3 \
             FOR UPDATE",
        )
        .bind(SubjectId::INHERIT)
        .bind(object_type)
        .bind(object_id)
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to inspect inheritance state",
        ))?;
        if isolated.as_deref() == Some("none") {
            rollback_transaction(transaction)
                .await
                .map_err(RepositoryError::storage("Failed to roll back owner clear"))?;
            return Ok(ClearOwnerOutcome::Isolated);
        }
        let previous_rows = sqlx::query_scalar::<_, String>(
            "DELETE FROM access_relations \
             WHERE object_type = $1 AND object_id = $2 AND relation = 'owner' \
             RETURNING subject_id",
        )
        .bind(object_type)
        .bind(object_id)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to clear owner"))?;
        let previous = previous_rows
            .into_iter()
            .map(|value| {
                SubjectId::parse(&value)
                    .map_err(RepositoryError::corrupt("Invalid access subject id"))
            })
            .collect::<RepositoryResult<Vec<_>>>()?;
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage("Failed to commit owner clear"))?;
        if !previous.is_empty() {
            self.access_cache.note_local_access_change();
        }
        Ok(ClearOwnerOutcome::Cleared(previous))
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<bool> {
        let deleted = sqlx::query(
            "DELETE FROM access_relations \
             WHERE subject_id = $1 AND object_type = $2 AND object_id = $3",
        )
        .bind(subject_id.as_str())
        .bind(object_type)
        .bind(object_id)
        .execute(&self.pool)
        .await
        .map(|result| result.rows_affected() > 0)
        .map_err(RepositoryError::storage("Failed to delete access relation"))?;
        if deleted {
            self.access_cache.note_local_access_change();
        }
        Ok(deleted)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client"))]
    async fn delete_non_owner_relation(
        &self,
        subject_id: &SubjectId,
        object_type: &str,
        object_id: &str,
    ) -> RepositoryResult<DeleteRelationOutcome> {
        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start access relation deletion",
        ))?;
        let existing = sqlx::query_scalar::<_, String>(
            "SELECT relation FROM access_relations \
             WHERE subject_id = $1 AND object_type = $2 AND object_id = $3 \
             FOR UPDATE",
        )
        .bind(subject_id.as_str())
        .bind(object_type)
        .bind(object_id)
        .fetch_optional(&mut *transaction)
        .await
        .map_err(RepositoryError::storage("Failed to load access relation"))?;
        let outcome = match existing.as_deref() {
            None => DeleteRelationOutcome::NotFound,
            Some("owner") => DeleteRelationOutcome::ProtectedOwner,
            Some(_) => {
                sqlx::query(
                    "DELETE FROM access_relations \
                     WHERE subject_id = $1 AND object_type = $2 AND object_id = $3",
                )
                .bind(subject_id.as_str())
                .bind(object_type)
                .bind(object_id)
                .execute(&mut *transaction)
                .await
                .map_err(RepositoryError::storage("Failed to delete access relation"))?;
                DeleteRelationOutcome::Deleted
            }
        };
        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit access relation deletion",
            ))?;
        if outcome == DeleteRelationOutcome::Deleted {
            self.access_cache.note_local_access_change();
        }
        Ok(outcome)
    }

    #[tracing::instrument(skip_all, fields(db.system.name = "postgresql", otel.kind = "client", changes = changes.len()))]
    async fn apply_non_owner_relation_changes(
        &self,
        changes: &[BatchRelationChange],
        private_folder_owner: Option<&SubjectId>,
    ) -> RepositoryResult<BatchRelationOutcome> {
        if changes.is_empty() {
            return Ok(BatchRelationOutcome::Applied {
                deleted_keys: Vec::new(),
            });
        }
        let mut dedup_positions: HashMap<(&str, &str, &str), usize> =
            HashMap::with_capacity(changes.len());
        let mut collapsed: Vec<&BatchRelationChange> = Vec::with_capacity(changes.len());
        for change in changes {
            let key = (
                change.subject_id.as_str(),
                change.object_type.as_str(),
                change.object_id.as_str(),
            );
            if let Some(&pos) = dedup_positions.get(&key) {
                collapsed[pos] = change;
            } else {
                dedup_positions.insert(key, collapsed.len());
                collapsed.push(change);
            }
        }

        let mut all_subjects: Vec<&str> = Vec::with_capacity(collapsed.len());
        let mut all_types: Vec<&str> = Vec::with_capacity(collapsed.len());
        let mut all_objects: Vec<&str> = Vec::with_capacity(collapsed.len());

        let mut del_subjects: Vec<&str> = Vec::new();
        let mut del_types: Vec<&str> = Vec::new();
        let mut del_objects: Vec<&str> = Vec::new();

        let mut ins_subjects: Vec<&str> = Vec::new();
        let mut ins_types: Vec<&str> = Vec::new();
        let mut ins_objects: Vec<&str> = Vec::new();
        let mut ins_relations: Vec<&str> = Vec::new();

        for change in &collapsed {
            all_subjects.push(change.subject_id.as_str());
            all_types.push(change.object_type.as_str());
            all_objects.push(change.object_id.as_str());
            if let Some(relation) = change.relation.as_deref() {
                ins_subjects.push(change.subject_id.as_str());
                ins_types.push(change.object_type.as_str());
                ins_objects.push(change.object_id.as_str());
                ins_relations.push(relation);
            } else {
                del_subjects.push(change.subject_id.as_str());
                del_types.push(change.object_type.as_str());
                del_objects.push(change.object_id.as_str());
            }
        }

        let mut transaction = self.pool.begin().await.map_err(RepositoryError::storage(
            "Failed to start batched access relation update",
        ))?;

        let existing_relations: Vec<String> = sqlx::query_scalar(
            "SELECT r.relation \
             FROM access_relations r \
             JOIN unnest($1::text[], $2::text[], $3::text[]) \
                  AS t(subject_id, object_type, object_id) \
               ON r.subject_id = t.subject_id \
              AND r.object_type = t.object_type \
              AND r.object_id = t.object_id \
             ORDER BY r.subject_id, r.object_type, r.object_id \
             FOR UPDATE",
        )
        .bind(&all_subjects)
        .bind(&all_types)
        .bind(&all_objects)
        .fetch_all(&mut *transaction)
        .await
        .map_err(RepositoryError::storage(
            "Failed to inspect existing access relations",
        ))?;

        if existing_relations
            .iter()
            .any(|relation| relation == "owner")
        {
            rollback_transaction(transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to roll back protected owner relation update",
                ))?;
            return Ok(BatchRelationOutcome::ProtectedOwner);
        }

        let expected_upserts = i64::try_from(ins_subjects.len()).unwrap_or(i64::MAX);
        let (deleted_rows, upserted_count): (Vec<PgRow>, i64) = if !del_subjects.is_empty()
            && !ins_subjects.is_empty()
        {
            let rows = sqlx::query(
                    "WITH deleted AS ( \
                         DELETE FROM access_relations r \
                         USING unnest($1::text[], $2::text[], $3::text[]) \
                               AS d(subject_id, object_type, object_id) \
                         WHERE r.subject_id = d.subject_id \
                           AND r.object_type = d.object_type \
                           AND r.object_id = d.object_id \
                           AND r.relation <> 'owner' \
                         RETURNING r.subject_id, r.object_type, r.object_id \
                     ), \
                     upserted AS ( \
                         INSERT INTO access_relations (subject_id, object_type, object_id, relation) \
                         SELECT u.subject_id, u.object_type, u.object_id, u.relation \
                         FROM unnest($4::text[], $5::text[], $6::text[], $7::text[]) \
                              AS u(subject_id, object_type, object_id, relation) \
                         ON CONFLICT (subject_id, object_type, object_id) \
                         DO UPDATE SET relation = EXCLUDED.relation \
                         WHERE access_relations.relation <> 'owner' \
                         RETURNING 1 \
                     ) \
                     SELECT d.subject_id, d.object_type, d.object_id, u.upserted_count \
                     FROM (SELECT count(*)::bigint AS upserted_count FROM upserted) u \
                     LEFT JOIN deleted d ON true",
                )
                .bind(&del_subjects)
                .bind(&del_types)
                .bind(&del_objects)
                .bind(&ins_subjects)
                .bind(&ins_types)
                .bind(&ins_objects)
                .bind(&ins_relations)
                .fetch_all(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to apply batched access relation changes",
                ))?;
            let count: i64 = match rows.first() {
                Some(row) => column(row, "upserted_count")?,
                None => 0,
            };
            (rows, count)
        } else if !del_subjects.is_empty() {
            let rows = sqlx::query(
                "DELETE FROM access_relations r \
                     USING unnest($1::text[], $2::text[], $3::text[]) \
                           AS d(subject_id, object_type, object_id) \
                     WHERE r.subject_id = d.subject_id \
                       AND r.object_type = d.object_type \
                       AND r.object_id = d.object_id \
                       AND r.relation <> 'owner' \
                     RETURNING r.subject_id, r.object_type, r.object_id",
            )
            .bind(&del_subjects)
            .bind(&del_types)
            .bind(&del_objects)
            .fetch_all(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to delete batched access relations",
            ))?;
            (rows, 0)
        } else {
            let result = sqlx::query(
                "INSERT INTO access_relations (subject_id, object_type, object_id, relation) \
                     SELECT u.subject_id, u.object_type, u.object_id, u.relation \
                     FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) \
                          AS u(subject_id, object_type, object_id, relation) \
                     ON CONFLICT (subject_id, object_type, object_id) \
                     DO UPDATE SET relation = EXCLUDED.relation \
                     WHERE access_relations.relation <> 'owner'",
            )
            .bind(&ins_subjects)
            .bind(&ins_types)
            .bind(&ins_objects)
            .bind(&ins_relations)
            .execute(&mut *transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to upsert batched access relations",
            ))?;
            let count = i64::try_from(result.rows_affected()).unwrap_or(i64::MAX);
            (Vec::new(), count)
        };

        if upserted_count != expected_upserts {
            rollback_transaction(transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to roll back protected owner relation update",
                ))?;
            return Ok(BatchRelationOutcome::ProtectedOwner);
        }

        let mut deleted_keys = Vec::with_capacity(deleted_rows.len());
        for row in &deleted_rows {
            let Some(subject_raw) = column::<Option<String>>(row, "subject_id")? else {
                continue;
            };
            let subject_id = SubjectId::parse(&subject_raw)
                .map_err(RepositoryError::corrupt("Invalid access relation subject"))?;
            let object_type: String = column(row, "object_type")?;
            let object_id: String = column(row, "object_id")?;
            deleted_keys.push((subject_id, object_type, object_id));
        }

        let mut pinned_owners = false;
        if let Some(owner) = private_folder_owner {
            let mut private_types: Vec<&str> = Vec::new();
            let mut private_ids: Vec<&str> = Vec::new();
            for change in &collapsed {
                if matches!(change.object_type.as_str(), "folder" | "document")
                    && change.subject_id.is_inherit()
                    && change.relation.as_deref() == Some("none")
                    && !private_types.iter().zip(&private_ids).any(|(kind, id)| {
                        *kind == change.object_type.as_str() && *id == change.object_id.as_str()
                    })
                {
                    private_types.push(change.object_type.as_str());
                    private_ids.push(change.object_id.as_str());
                }
            }
            if !private_ids.is_empty() {
                let inserted = sqlx::query(
                    "INSERT INTO access_relations (subject_id, object_type, object_id, relation) \
                     SELECT $1, t.object_type, t.object_id, 'owner' \
                     FROM unnest($2::text[], $3::text[]) AS t(object_type, object_id) \
                     WHERE NOT EXISTS ( \
                         SELECT 1 FROM access_relations existing \
                         WHERE existing.object_type = t.object_type \
                           AND existing.object_id = t.object_id \
                           AND existing.relation = 'owner' \
                     ) \
                     ON CONFLICT (subject_id, object_type, object_id) \
                     DO UPDATE SET relation = 'owner'",
                )
                .bind(owner.as_str())
                .bind(&private_types)
                .bind(&private_ids)
                .execute(&mut *transaction)
                .await
                .map_err(RepositoryError::storage(
                    "Failed to pin owner on private item",
                ))?;
                pinned_owners = inserted.rows_affected() > 0;
            }
        }

        commit_transaction(transaction)
            .await
            .map_err(RepositoryError::storage(
                "Failed to commit batched access relation changes",
            ))?;

        if !deleted_keys.is_empty() || !ins_subjects.is_empty() || pinned_owners {
            self.access_cache.note_local_access_change();
        }
        Ok(BatchRelationOutcome::Applied { deleted_keys })
    }
}

#[cfg(test)]
mod tests {
    use super::{AccessCache, AllInheritanceBreaks};
    use crate::ports::repository::{AccessRelation, DocumentId, ObjectId, SubjectId};

    fn relation(
        subject: SubjectId,
        object_type: &str,
        object_id: ObjectId,
        rel: &str,
    ) -> AccessRelation {
        AccessRelation {
            subject_id: subject,
            object_type: object_type.to_string(),
            object_id,
            relation: rel.to_string(),
        }
    }

    #[test]
    fn access_cache_invalidates_monotonically_and_ignores_stale_inserts() {
        let cache = AccessCache::default();
        let subjects = vec!["group:admin".to_string()];
        let rel = vec![relation(
            SubjectId::group("admin"),
            "system",
            ObjectId::parse("workspace"),
            "admin",
        )];

        cache.insert_subjects_relations(5, subjects.clone(), rel.clone());
        assert_eq!(
            cache.get_subjects_relations(5, &subjects),
            Some(rel.clone())
        );

        cache.insert_subjects_relations(4, subjects.clone(), Vec::new());
        assert_eq!(cache.get_subjects_relations(5, &subjects), Some(rel));

        assert_eq!(cache.get_subjects_relations(6, &subjects), None);
        assert_eq!(cache.get_subjects_relations(5, &subjects), None);

        cache.insert_subjects_relations(6, subjects.clone(), Vec::new());
        assert_eq!(cache.get_subjects_relations(6, &subjects), Some(Vec::new()));
    }

    #[test]
    fn inheritance_breaks_matching_deduplicates_and_preserves_order() {
        let doc_a = DocumentId::new();
        let doc_b = DocumentId::new();
        let folder_a = "0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000010";
        let breaks = AllInheritanceBreaks::from_relations(vec![
            relation(
                SubjectId::inherit(),
                "document",
                ObjectId::document(doc_a),
                "none",
            ),
            relation(
                SubjectId::inherit(),
                "folder",
                ObjectId::folder(folder_a),
                "none",
            ),
        ]);

        let matched = breaks.matching(
            &[doc_a, doc_b, doc_a],
            &[folder_a.to_string(), folder_a.to_string()],
        );
        assert_eq!(matched.len(), 2);
        assert_eq!(matched[0].object_type, "document");
        assert_eq!(matched[0].object_id, ObjectId::document(doc_a));
        assert_eq!(matched[1].object_type, "folder");
        assert_eq!(matched[1].object_id, ObjectId::folder(folder_a));
        assert_eq!(breaks.folder_breaks.len(), 1);
    }

    #[test]
    fn access_cache_fast_path_falls_back_on_disconnect_and_local_write() {
        let cache = AccessCache::default();
        assert_eq!(cache.try_cached_generation(), None);

        let seq = cache.begin_generation_sync();
        cache.finish_generation_sync(seq, 3);
        assert_eq!(cache.try_cached_generation(), None);

        cache.set_listener_connected(true);
        assert_eq!(cache.try_cached_generation(), Some(3));

        assert!(cache.observe_generation(4));
        assert_eq!(cache.try_cached_generation(), Some(4));
        assert!(!cache.observe_generation(4));
        assert!(!cache.observe_generation(2));

        cache.note_local_access_change();
        assert_eq!(cache.try_cached_generation(), None);

        let sync_seq = cache.begin_generation_sync();
        cache.note_local_access_change();
        cache.finish_generation_sync(sync_seq, 5);
        assert_eq!(cache.try_cached_generation(), None);

        let final_seq = cache.begin_generation_sync();
        cache.finish_generation_sync(final_seq, 6);
        assert_eq!(cache.try_cached_generation(), Some(6));

        cache.set_listener_connected(false);
        assert_eq!(cache.try_cached_generation(), None);
    }
}
