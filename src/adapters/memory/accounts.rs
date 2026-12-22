use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
};

use chrono::{DateTime, Utc};
use tokio::sync::Mutex;

use super::{LiveDocumentSet, NotificationStore, RelationStore, rejected};
use crate::{
    auth::{ADMIN_GROUP, MEMBER_GROUP},
    ports::{
        blob_store::BlobKey,
        repository::{
            DirectoryUserRecord, DocumentId, GroupDeletion, GroupSummary, Invitation, InvitationId,
            InvitationRepository, NewUserNotification, NotificationReadCursor,
            OnboardingRepository, PushSubscriptionInput, PushSubscriptionRecord, RepositoryError,
            RepositoryResult, SessionRepository, SubjectId, SyncedUserGroups, User,
            UserFavoriteRecord, UserId, UserNotificationRecord, UserProfile, UserRepository,
            UserSummary, UserViewPreferenceRecord, VapidKeyRecord, avatar_blob_key,
            normalize_groups, plan_oidc_group_sync,
        },
    },
};

pub struct InMemoryUserRepository {
    users: std::sync::Mutex<Vec<User>>,
    groups: std::sync::Mutex<BTreeSet<String>>,
    oidc_groups: std::sync::Mutex<HashMap<UserId, BTreeSet<String>>>,
    deleted: std::sync::Mutex<HashMap<UserId, DateTime<Utc>>>,
    identities: std::sync::Mutex<HashMap<(String, String), UserId>>,
    favorites: std::sync::Mutex<HashMap<UserId, Vec<UserFavoriteRecord>>>,
    view_preferences: std::sync::Mutex<HashMap<UserId, BTreeMap<String, UserViewPreferenceRecord>>>,
    pub(super) notifications: NotificationStore,
    pub(super) live_documents: LiveDocumentSet,
    notification_cursors: std::sync::Mutex<HashMap<UserId, StoredNotificationCursor>>,
    vapid_key: std::sync::Mutex<Option<VapidKeyRecord>>,
    push_subscriptions: std::sync::Mutex<Vec<PushSubscriptionRecord>>,
    pub(super) relations: RelationStore,
    pub(super) permission_generation: Arc<AtomicI64>,
}

impl InMemoryUserRepository {
    pub fn new() -> Self {
        Self {
            users: std::sync::Mutex::new(Vec::new()),
            groups: std::sync::Mutex::new(BTreeSet::new()),
            oidc_groups: std::sync::Mutex::new(HashMap::new()),
            deleted: std::sync::Mutex::new(HashMap::new()),
            identities: std::sync::Mutex::new(HashMap::new()),
            favorites: std::sync::Mutex::new(HashMap::new()),
            view_preferences: std::sync::Mutex::new(HashMap::new()),
            notifications: Arc::new(std::sync::Mutex::new(HashMap::new())),
            live_documents: Arc::new(std::sync::Mutex::new(None)),
            notification_cursors: std::sync::Mutex::new(HashMap::new()),
            vapid_key: std::sync::Mutex::new(None),
            push_subscriptions: std::sync::Mutex::new(Vec::new()),
            relations: RelationStore::default(),
            permission_generation: Arc::new(AtomicI64::new(1)),
        }
    }

    fn bump_permission_generation(&self) {
        self.permission_generation.fetch_add(1, Ordering::SeqCst);
    }

    pub fn set_password_hash(&self, id: UserId, password_hash: &str) {
        if let Some(user) = self
            .users
            .lock()
            .unwrap()
            .iter_mut()
            .find(|user| user.id == id)
        {
            user.password_hash = password_hash.to_string();
        }
    }

    fn with_oidc_managed(&self, mut user: User) -> User {
        user.oidc_managed = self
            .identities
            .lock()
            .unwrap()
            .values()
            .any(|&linked| linked == user.id);
        user
    }
}

impl Default for InMemoryUserRepository {
    fn default() -> Self {
        Self::new()
    }
}

type StoredNotificationCursor = (DateTime<Utc>, Option<String>);

fn admin_grant_key() -> (String, String, String) {
    (
        SubjectId::group(ADMIN_GROUP).to_string(),
        "system".to_string(),
        crate::auth::WORKSPACE_SYSTEM.to_string(),
    )
}

fn has_admin(groups: &[String]) -> bool {
    groups.iter().any(|group| group == ADMIN_GROUP)
}

fn another_administrator_remains(
    users: &[User],
    deleted: &HashMap<UserId, DateTime<Utc>>,
    id: UserId,
) -> bool {
    users
        .iter()
        .any(|user| user.id != id && !deleted.contains_key(&user.id) && has_admin(&user.groups))
}

fn group_sort_key(name: &str) -> (u8, &str) {
    match name {
        ADMIN_GROUP => (0, name),
        MEMBER_GROUP => (1, name),
        _ => (2, name),
    }
}

#[async_trait::async_trait]
impl UserRepository for InMemoryUserRepository {
    async fn ensure_group(&self, name: &str) -> RepositoryResult<()> {
        let mut relations = self.relations.lock().await;
        self.groups.lock().unwrap().insert(name.to_string());
        if name == ADMIN_GROUP {
            relations.insert(admin_grant_key(), "admin".to_string());
            self.bump_permission_generation();
        }
        Ok(())
    }

    async fn list_groups(&self) -> RepositoryResult<Vec<GroupSummary>> {
        let groups = self.groups.lock().unwrap();
        let mut summaries: Vec<GroupSummary> = groups.iter().map(GroupSummary::new).collect();
        summaries
            .sort_by(|left, right| group_sort_key(&left.name).cmp(&group_sort_key(&right.name)));
        Ok(summaries)
    }

    async fn create_group(&self, name: &str) -> RepositoryResult<bool> {
        Ok(self.groups.lock().unwrap().insert(name.to_string()))
    }

    async fn delete_group(&self, name: &str) -> RepositoryResult<GroupDeletion> {
        let mut relations = self.relations.lock().await;
        let deleted = self.deleted.lock().unwrap();
        let mut users = self.users.lock().unwrap();
        let mut groups = self.groups.lock().unwrap();
        if !groups.contains(name) {
            return Ok(GroupDeletion::NotFound);
        }
        if users
            .iter()
            .any(|user| !deleted.contains_key(&user.id) && user.groups.iter().any(|g| g == name))
        {
            return Ok(GroupDeletion::InUse);
        }
        for user in users.iter_mut() {
            if user.groups.iter().any(|g| g == name) {
                user.groups.retain(|g| g != name);
                if user.groups.is_empty() {
                    user.groups.push(MEMBER_GROUP.to_string());
                }
            }
        }
        let mut oidc_groups = self.oidc_groups.lock().unwrap();
        for synced in oidc_groups.values_mut() {
            synced.remove(name);
        }
        oidc_groups.retain(|_, synced| !synced.is_empty());
        drop(oidc_groups);
        let subject = SubjectId::group(name).to_string();
        relations.retain(|(holder, _, _), _| *holder != subject);
        groups.remove(name);
        self.bump_permission_generation();
        Ok(GroupDeletion::Deleted)
    }

    async fn create_user(&self, user: &User) -> RepositoryResult<()> {
        let deleted = self.deleted.lock().unwrap();
        let mut users = self.users.lock().unwrap();
        if users.iter().any(|existing| {
            !deleted.contains_key(&existing.id) && existing.username == user.username
        }) {
            return Err(RepositoryError::UsernameTaken);
        }
        let mut stored = user.clone();
        stored.groups = normalize_groups(&stored.groups);
        users.push(stored);
        self.bump_permission_generation();
        Ok(())
    }

    async fn get_user_by_username(&self, username: &str) -> RepositoryResult<Option<User>> {
        let deleted = self.deleted.lock().unwrap();
        let user = self
            .users
            .lock()
            .unwrap()
            .iter()
            .find(|user| !deleted.contains_key(&user.id) && user.username == username)
            .cloned();
        drop(deleted);
        Ok(user.map(|user| self.with_oidc_managed(user)))
    }

    async fn get_user_by_id(&self, id: UserId) -> RepositoryResult<Option<User>> {
        let deleted = self.deleted.lock().unwrap();
        if deleted.contains_key(&id) {
            return Ok(None);
        }
        let user = self
            .users
            .lock()
            .unwrap()
            .iter()
            .find(|user| user.id == id)
            .cloned();
        drop(deleted);
        Ok(user.map(|user| self.with_oidc_managed(user)))
    }

    async fn get_user_summaries_by_ids_including_deleted(
        &self,
        ids: &[UserId],
    ) -> RepositoryResult<HashMap<UserId, UserSummary>> {
        let users = self.users.lock().unwrap();
        let mut matched = HashMap::with_capacity(ids.len());
        for &id in ids {
            if matched.contains_key(&id) {
                continue;
            }
            if let Some(user) = users.iter().find(|user| user.id == id) {
                matched.insert(id, user.summary());
            }
        }
        Ok(matched)
    }

    async fn list_users(&self) -> RepositoryResult<Vec<UserSummary>> {
        let deleted = self.deleted.lock().unwrap();
        let users = self.users.lock().unwrap();
        let mut summaries: Vec<UserSummary> = users
            .iter()
            .filter(|user| !deleted.contains_key(&user.id))
            .map(User::summary)
            .collect();
        summaries.sort_by(|left, right| left.username.cmp(&right.username));
        Ok(summaries)
    }

    async fn list_users_including_deleted(&self) -> RepositoryResult<Vec<DirectoryUserRecord>> {
        let deleted = self.deleted.lock().unwrap();
        let users = self.users.lock().unwrap();
        let mut records: Vec<DirectoryUserRecord> = users
            .iter()
            .map(|user| DirectoryUserRecord {
                summary: user.summary(),
                deleted_at: deleted.get(&user.id).copied(),
            })
            .collect();
        records.sort_by(|left, right| {
            left.summary
                .username
                .cmp(&right.summary.username)
                .then_with(|| left.summary.id.cmp(&right.summary.id))
        });
        Ok(records)
    }

    async fn update_user(&self, user: &UserSummary) -> RepositoryResult<()> {
        let _relations = self.relations.lock().await;
        let deleted = self.deleted.lock().unwrap();
        let mut users = self.users.lock().unwrap();
        if deleted.contains_key(&user.id) {
            return Err(rejected("User not found"));
        }
        let next_groups = normalize_groups(&user.groups);
        if users.iter().any(|existing| {
            existing.id == user.id && has_admin(&existing.groups) && !has_admin(&next_groups)
        }) && !another_administrator_remains(&users, &deleted, user.id)
        {
            return Err(RepositoryError::LastAdministrator);
        }
        if users.iter().any(|existing| {
            existing.id != user.id
                && !deleted.contains_key(&existing.id)
                && existing.username == user.username
        }) {
            return Err(RepositoryError::UsernameTaken);
        }
        let Some(existing) = users.iter_mut().find(|existing| existing.id == user.id) else {
            return Err(rejected("User not found"));
        };
        existing.username.clone_from(&user.username);
        if existing.groups != next_groups {
            let kept: HashSet<&str> = next_groups.iter().map(String::as_str).collect();
            let mut oidc_groups = self.oidc_groups.lock().unwrap();
            if let Some(synced) = oidc_groups.get_mut(&user.id) {
                synced.retain(|group| kept.contains(group.as_str()));
                if synced.is_empty() {
                    oidc_groups.remove(&user.id);
                }
            }
            existing.groups = next_groups;
            self.bump_permission_generation();
        }
        Ok(())
    }

    async fn soft_delete_user(&self, id: UserId, _actor_id: UserId) -> RepositoryResult<bool> {
        let _relations = self.relations.lock().await;
        let mut deleted = self.deleted.lock().unwrap();
        let users = self.users.lock().unwrap();
        let Some(user) = users.iter().find(|user| user.id == id) else {
            return Ok(false);
        };
        if deleted.contains_key(&id) {
            return Ok(false);
        }
        if has_admin(&user.groups) && !another_administrator_remains(&users, &deleted, id) {
            return Err(RepositoryError::LastAdministrator);
        }
        let inserted = deleted.insert(id, Utc::now()).is_none();
        if inserted {
            self.bump_permission_generation();
        }
        Ok(inserted)
    }

    async fn set_user_profile(&self, id: UserId, profile: &UserProfile) -> RepositoryResult<()> {
        let deleted = self.deleted.lock().unwrap();
        let mut users = self.users.lock().unwrap();
        if let Some(user) = users
            .iter_mut()
            .find(|user| user.id == id && !deleted.contains_key(&user.id))
        {
            user.profile = profile.clone();
        }
        Ok(())
    }

    async fn avatar_blob_keys(&self) -> RepositoryResult<HashSet<BlobKey>> {
        Ok(self
            .users
            .lock()
            .unwrap()
            .iter()
            .filter_map(|user| user.profile.avatar_url.as_deref().and_then(avatar_blob_key))
            .collect())
    }

    async fn get_user_by_identity(
        &self,
        issuer: &str,
        subject: &str,
    ) -> RepositoryResult<Option<User>> {
        let Some(id) = self
            .identities
            .lock()
            .unwrap()
            .get(&(issuer.to_string(), subject.to_string()))
            .copied()
        else {
            return Ok(None);
        };
        self.get_user_by_id(id).await
    }

    async fn link_identity(&self, id: UserId, issuer: &str, subject: &str) -> RepositoryResult<()> {
        let deleted = self.deleted.lock().unwrap();
        let live = self
            .users
            .lock()
            .unwrap()
            .iter()
            .any(|user| user.id == id && !deleted.contains_key(&user.id));
        if !live {
            return Err(rejected("User not found"));
        }
        let mut identities = self.identities.lock().unwrap();
        let has_issuer = identities
            .iter()
            .any(|((linked_issuer, _), user)| *user == id && linked_issuer == issuer);
        let key = (issuer.to_string(), subject.to_string());
        let held_by_live = identities
            .get(&key)
            .is_some_and(|user| *user != id && !deleted.contains_key(user));
        if has_issuer || held_by_live {
            return Err(RepositoryError::IdentityTaken);
        }
        identities.insert(key, id);
        Ok(())
    }

    async fn create_user_with_identity(
        &self,
        user: &User,
        oidc_groups: &[String],
        issuer: &str,
        subject: &str,
    ) -> RepositoryResult<()> {
        let deleted = self.deleted.lock().unwrap();
        let mut users = self.users.lock().unwrap();
        let mut identities = self.identities.lock().unwrap();
        if users.iter().any(|existing| {
            !deleted.contains_key(&existing.id) && existing.username == user.username
        }) {
            return Err(RepositoryError::UsernameTaken);
        }
        let key = (issuer.to_string(), subject.to_string());
        if identities
            .get(&key)
            .is_some_and(|linked| !deleted.contains_key(linked))
        {
            return Err(RepositoryError::IdentityTaken);
        }
        let oidc_set: BTreeSet<String> = normalize_groups(oidc_groups)
            .into_iter()
            .filter(|group| group != MEMBER_GROUP)
            .collect();
        let mut stored = user.clone();
        stored.groups = normalize_groups(stored.groups.iter().chain(oidc_set.iter()));
        users.push(stored);
        if !oidc_set.is_empty() {
            self.oidc_groups.lock().unwrap().insert(user.id, oidc_set);
        }
        identities.insert(key, user.id);
        self.bump_permission_generation();
        Ok(())
    }

    async fn list_manual_user_groups(&self, id: UserId) -> RepositoryResult<Vec<String>> {
        let deleted = self.deleted.lock().unwrap();
        if deleted.contains_key(&id) {
            return Ok(Vec::new());
        }
        let users = self.users.lock().unwrap();
        let Some(user) = users.iter().find(|user| user.id == id) else {
            return Ok(Vec::new());
        };
        let oidc_groups = self.oidc_groups.lock().unwrap();
        let synced = oidc_groups.get(&id);
        Ok(normalize_groups(user.groups.iter().filter(|group| {
            group.as_str() == MEMBER_GROUP
                || !synced.is_some_and(|set| set.contains(group.as_str()))
        })))
    }

    async fn sync_oidc_groups(
        &self,
        id: UserId,
        oidc_groups: &[String],
        fallback_group: Option<&str>,
    ) -> RepositoryResult<Option<SyncedUserGroups>> {
        let _relations = self.relations.lock().await;
        let deleted = self.deleted.lock().unwrap();
        if deleted.contains_key(&id) {
            return Ok(None);
        }
        let mut users = self.users.lock().unwrap();
        let Some(index) = users.iter().position(|user| user.id == id) else {
            return Ok(None);
        };
        let mut oidc_map = self.oidc_groups.lock().unwrap();
        let existing_oidc: BTreeSet<String> = oidc_map
            .get(&id)
            .into_iter()
            .flat_map(|set| set.iter())
            .filter(|group| group.as_str() != MEMBER_GROUP)
            .cloned()
            .collect();
        let manual_groups: BTreeSet<String> = normalize_groups(&users[index].groups)
            .into_iter()
            .filter(|group| group == MEMBER_GROUP || !existing_oidc.contains(group))
            .collect();
        let plan =
            plan_oidc_group_sync(&manual_groups, &existing_oidc, oidc_groups, fallback_group);
        let username = users[index].username.clone();
        if !plan.changed() {
            return Ok(Some(SyncedUserGroups {
                username,
                previous_groups: plan.previous_groups,
                groups: plan.next_groups,
                changed: false,
            }));
        }
        if plan.drops_admin() && !another_administrator_remains(&users, &deleted, id) {
            return Err(RepositoryError::LastAdministrator);
        }
        let mut next_oidc = existing_oidc;
        for removed in &plan.to_delete {
            next_oidc.remove(removed);
        }
        for added in &plan.to_insert {
            next_oidc.insert(added.clone());
        }
        if next_oidc.is_empty() {
            oidc_map.remove(&id);
        } else {
            oidc_map.insert(id, next_oidc);
        }
        users[index].groups.clone_from(&plan.next_groups);
        self.bump_permission_generation();
        Ok(Some(SyncedUserGroups {
            username,
            previous_groups: plan.previous_groups,
            groups: plan.next_groups,
            changed: true,
        }))
    }

    async fn list_user_favorites(
        &self,
        user_id: UserId,
    ) -> RepositoryResult<Vec<UserFavoriteRecord>> {
        Ok(self
            .favorites
            .lock()
            .unwrap()
            .get(&user_id)
            .cloned()
            .unwrap_or_default())
    }

    async fn replace_user_favorites(
        &self,
        user_id: UserId,
        favorites: &[UserFavoriteRecord],
    ) -> RepositoryResult<Vec<UserFavoriteRecord>> {
        let next = favorites.to_vec();
        self.favorites.lock().unwrap().insert(user_id, next.clone());
        Ok(next)
    }

    async fn list_user_view_preferences(
        &self,
        user_id: UserId,
    ) -> RepositoryResult<Vec<UserViewPreferenceRecord>> {
        Ok(self
            .view_preferences
            .lock()
            .unwrap()
            .get(&user_id)
            .map_or_default(|map| map.values().cloned().collect()))
    }

    async fn set_user_view_preference(
        &self,
        user_id: UserId,
        preference: &UserViewPreferenceRecord,
    ) -> RepositoryResult<UserViewPreferenceRecord> {
        let mut guard = self.view_preferences.lock().unwrap();
        let map = guard.entry(user_id).or_default();
        if !map.contains_key(&preference.scope_key)
            && map.len() >= planrs_api::MAX_USER_VIEW_PREFERENCES
        {
            return Err(RepositoryError::InvalidCommand(format!(
                "At most {} view preferences may be saved",
                planrs_api::MAX_USER_VIEW_PREFERENCES
            )));
        }
        map.insert(preference.scope_key.clone(), preference.clone());
        Ok(preference.clone())
    }

    async fn insert_user_notifications(
        &self,
        notifications: &[NewUserNotification],
    ) -> RepositoryResult<Vec<UserNotificationRecord>> {
        if notifications.is_empty() {
            return Ok(Vec::new());
        }
        let live_guard = self.live_documents.lock().unwrap();
        let mut guard = self.notifications.lock().unwrap();
        let mut inserted = Vec::with_capacity(notifications.len());
        for item in notifications {
            if let Some(live) = live_guard.as_ref()
                && let Some(doc_id) = item.document_id
                && !live.contains(&doc_id)
            {
                continue;
            }
            let bucket = guard.entry(item.user_id).or_default();
            if let Some(key) = item.dedup_key.as_deref()
                && bucket
                    .iter()
                    .any(|(_, _, existing)| existing.dedup_key.as_deref() == Some(key))
            {
                continue;
            }
            let mut action = item.action.clone();
            if let Some(live) = live_guard.as_ref()
                && let Some(owner_doc) = item.document_id
            {
                let crate::ports::repository::NotificationAction::Redirect {
                    document_id: ref target_str,
                    ..
                } = action;
                if let Ok(target_doc) = DocumentId::parse(target_str)
                    && target_doc != owner_doc
                    && !live.contains(&target_doc)
                {
                    action = crate::ports::repository::NotificationAction::Redirect {
                        document_id: owner_doc.to_string(),
                        block_id: None,
                        property: None,
                        label: None,
                    };
                }
            }
            let id = uuid::Uuid::now_v7();
            let created_at = item.created_at.unwrap_or_else(Utc::now);
            let record = UserNotificationRecord {
                id: id.to_string(),
                user_id: item.user_id,
                kind: item.kind,
                title: item.title.clone(),
                body: item.body.clone(),
                actor_id: item.actor_id,
                document_id: item.document_id,
                action,
                dedup_key: item.dedup_key.clone(),
                created_at: created_at.to_rfc3339(),
                read_at: None,
            };
            bucket.push((created_at, id, record.clone()));
            inserted.push(record);
        }
        Ok(inserted)
    }

    async fn list_user_notifications(
        &self,
        user_id: UserId,
        before: Option<(DateTime<Utc>, uuid::Uuid)>,
        limit: usize,
    ) -> RepositoryResult<Vec<UserNotificationRecord>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let guard = self.notifications.lock().unwrap();
        let Some(bucket) = guard.get(&user_id) else {
            return Ok(Vec::new());
        };
        let mut entries = bucket.clone();
        entries.sort_by(|(ts_a, id_a, _), (ts_b, id_b, _)| {
            ts_b.cmp(ts_a).then_with(|| id_b.cmp(id_a))
        });
        Ok(entries
            .into_iter()
            .filter(|(ts, id, _)| match before {
                Some((before_ts, before_id)) => {
                    *ts < before_ts || (*ts == before_ts && *id < before_id)
                }
                None => true,
            })
            .take(limit)
            .map(|(_, _, record)| record)
            .collect())
    }

    async fn get_notification_read_cursor(
        &self,
        user_id: UserId,
    ) -> RepositoryResult<Option<NotificationReadCursor>> {
        let guard = self.notification_cursors.lock().unwrap();
        Ok(guard
            .get(&user_id)
            .map(|(read_at, notification_id)| NotificationReadCursor {
                read_at: read_at.to_rfc3339(),
                notification_id: notification_id.clone(),
            }))
    }

    async fn advance_notification_read_cursor(
        &self,
        user_id: UserId,
        read_at: DateTime<Utc>,
        notification_id: Option<&str>,
    ) -> RepositoryResult<NotificationReadCursor> {
        let mut guard = self.notification_cursors.lock().unwrap();
        let existing = guard.get(&user_id).cloned();
        let merged = planrs_api::merge_read_cursors_monotonic(
            existing,
            (read_at, notification_id.map(ToOwned::to_owned)),
        );
        guard.insert(user_id, merged.clone());
        Ok(NotificationReadCursor {
            read_at: merged.0.to_rfc3339(),
            notification_id: merged.1,
        })
    }

    async fn mark_user_notification_read(
        &self,
        user_id: UserId,
        notification_id: uuid::Uuid,
    ) -> RepositoryResult<Option<UserNotificationRecord>> {
        let mut guard = self.notifications.lock().unwrap();
        let Some(bucket) = guard.get_mut(&user_id) else {
            return Ok(None);
        };
        let Some((_, _, record)) = bucket.iter_mut().find(|(_, id, _)| *id == notification_id)
        else {
            return Ok(None);
        };
        if record.read_at.is_none() {
            record.read_at = Some(Utc::now().to_rfc3339());
        }
        Ok(Some(record.clone()))
    }

    async fn mark_user_notification_read_by_dedup_key(
        &self,
        user_id: UserId,
        dedup_key: &str,
    ) -> RepositoryResult<Option<UserNotificationRecord>> {
        let mut guard = self.notifications.lock().unwrap();
        let Some(bucket) = guard.get_mut(&user_id) else {
            return Ok(None);
        };
        let Some((_, _, record)) = bucket
            .iter_mut()
            .find(|(_, _, rec)| rec.dedup_key.as_deref() == Some(dedup_key))
        else {
            return Ok(None);
        };
        if record.read_at.is_none() {
            record.read_at = Some(Utc::now().to_rfc3339());
        }
        Ok(Some(record.clone()))
    }

    async fn list_user_notifications_by_dedup_keys(
        &self,
        user_id: UserId,
        dedup_keys: &[String],
    ) -> RepositoryResult<Vec<UserNotificationRecord>> {
        if dedup_keys.is_empty() {
            return Ok(Vec::new());
        }
        let wanted: HashSet<&str> = dedup_keys.iter().map(String::as_str).collect();
        let guard = self.notifications.lock().unwrap();
        let Some(bucket) = guard.get(&user_id) else {
            return Ok(Vec::new());
        };
        Ok(bucket
            .iter()
            .filter(|(_, _, record)| {
                record
                    .dedup_key
                    .as_deref()
                    .is_some_and(|key| wanted.contains(key))
            })
            .map(|(_, _, record)| record.clone())
            .collect())
    }

    async fn mark_recurring_task_notifications_read(
        &self,
        document_id: DocumentId,
        task_ids: &[String],
        dismissed_at: DateTime<Utc>,
    ) -> RepositoryResult<Vec<UserNotificationRecord>> {
        if task_ids.is_empty() {
            return Ok(Vec::new());
        }
        let wanted: HashSet<&str> = task_ids.iter().map(String::as_str).collect();
        let dismissed_iso = dismissed_at.to_rfc3339();
        let mut guard = self.notifications.lock().unwrap();
        let mut dismissed = Vec::new();
        for bucket in guard.values_mut() {
            for (_, _, record) in bucket.iter_mut() {
                if record.document_id != Some(document_id)
                    || record.kind != crate::ports::repository::NotificationKind::RecurringTaskDue
                    || record.read_at.is_some()
                {
                    continue;
                }
                let crate::ports::repository::NotificationAction::Redirect { ref block_id, .. } =
                    record.action;
                if block_id.as_deref().is_some_and(|id| wanted.contains(id)) {
                    record.read_at = Some(dismissed_iso.clone());
                    dismissed.push(record.clone());
                }
            }
        }
        Ok(dismissed)
    }

    async fn get_vapid_key(&self) -> RepositoryResult<Option<VapidKeyRecord>> {
        Ok(self.vapid_key.lock().unwrap().clone())
    }

    async fn insert_vapid_key_if_absent(
        &self,
        key: &VapidKeyRecord,
    ) -> RepositoryResult<VapidKeyRecord> {
        let mut guard = self.vapid_key.lock().unwrap();
        if let Some(existing) = guard.as_ref() {
            return Ok(existing.clone());
        }
        *guard = Some(key.clone());
        Ok(key.clone())
    }

    async fn upsert_push_subscription(&self, sub: &PushSubscriptionInput) -> RepositoryResult<()> {
        const MAX_SUBS_PER_USER: usize = 20;
        let mut guard = self.push_subscriptions.lock().unwrap();
        let now = Utc::now();
        if let Some(existing) = guard.iter_mut().find(|item| item.endpoint == sub.endpoint) {
            existing.user_id = sub.user_id;
            existing.p256dh = sub.p256dh.clone();
            existing.auth = sub.auth.clone();
            existing.user_agent = sub.user_agent.clone();
            existing.updated_at = now;
        } else {
            guard.push(PushSubscriptionRecord {
                id: uuid::Uuid::now_v7(),
                user_id: sub.user_id,
                endpoint: sub.endpoint.clone(),
                p256dh: sub.p256dh.clone(),
                auth: sub.auth.clone(),
                user_agent: sub.user_agent.clone(),
                updated_at: now,
            });
        }
        let mut user_indices: Vec<usize> = guard
            .iter()
            .enumerate()
            .filter_map(|(idx, item)| (item.user_id == sub.user_id).then_some(idx))
            .collect();
        if user_indices.len() > MAX_SUBS_PER_USER {
            user_indices.sort_by_key(|&idx| guard[idx].updated_at);
            let remove_count = user_indices.len() - MAX_SUBS_PER_USER;
            let drop_set: HashSet<usize> = user_indices.into_iter().take(remove_count).collect();
            let mut idx = 0usize;
            guard.retain(|_| {
                let keep = !drop_set.contains(&idx);
                idx += 1;
                keep
            });
        }
        Ok(())
    }

    async fn delete_push_subscription(
        &self,
        user_id: UserId,
        endpoint: &str,
    ) -> RepositoryResult<bool> {
        let mut guard = self.push_subscriptions.lock().unwrap();
        let before = guard.len();
        guard.retain(|item| !(item.user_id == user_id && item.endpoint == endpoint));
        Ok(guard.len() < before)
    }

    async fn delete_push_subscription_by_endpoint(&self, endpoint: &str) -> RepositoryResult<bool> {
        let mut guard = self.push_subscriptions.lock().unwrap();
        let before = guard.len();
        guard.retain(|item| item.endpoint != endpoint);
        Ok(guard.len() < before)
    }

    async fn list_user_push_subscriptions(
        &self,
        user_id: UserId,
    ) -> RepositoryResult<Vec<PushSubscriptionRecord>> {
        let guard = self.push_subscriptions.lock().unwrap();
        let mut items: Vec<PushSubscriptionRecord> = guard
            .iter()
            .filter(|item| item.user_id == user_id)
            .cloned()
            .collect();
        items.sort_by_key(|item| std::cmp::Reverse(item.updated_at));
        Ok(items)
    }
}

pub struct InMemoryOnboardingRepository {
    users: Arc<dyn UserRepository>,
    onboarding_complete: std::sync::Mutex<bool>,
    setup_lock: Mutex<()>,
}

impl InMemoryOnboardingRepository {
    pub fn new() -> Self {
        Self::with_users(Arc::new(InMemoryUserRepository::new()))
    }

    pub fn with_users(users: Arc<dyn UserRepository>) -> Self {
        Self {
            users,
            onboarding_complete: std::sync::Mutex::new(false),
            setup_lock: Mutex::new(()),
        }
    }
}

impl Default for InMemoryOnboardingRepository {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait::async_trait]
impl OnboardingRepository for InMemoryOnboardingRepository {
    async fn is_onboarding_complete(&self) -> RepositoryResult<bool> {
        let onboarding_complete = self.onboarding_complete.lock().unwrap();
        Ok(*onboarding_complete)
    }

    async fn create_initial_admin(&self, user: &User) -> RepositoryResult<bool> {
        let _guard = self.setup_lock.lock().await;
        if *self.onboarding_complete.lock().unwrap() {
            return Ok(false);
        }
        self.users.create_user(user).await?;
        *self.onboarding_complete.lock().unwrap() = true;
        Ok(true)
    }

    async fn create_initial_admin_with_identity(
        &self,
        user: &User,
        issuer: &str,
        subject: &str,
    ) -> RepositoryResult<bool> {
        let _guard = self.setup_lock.lock().await;
        if *self.onboarding_complete.lock().unwrap() {
            return Ok(false);
        }
        self.users
            .create_user_with_identity(user, &[], issuer, subject)
            .await?;
        *self.onboarding_complete.lock().unwrap() = true;
        Ok(true)
    }
}

struct StoredInvitation {
    code_hash: String,
    invitation: Invitation,
}

#[derive(Default)]
pub struct InMemoryInvitationRepository {
    invitations: Mutex<Vec<StoredInvitation>>,
}

#[async_trait::async_trait]
impl InvitationRepository for InMemoryInvitationRepository {
    async fn create_invitation(
        &self,
        id: InvitationId,
        code_hash: &str,
        groups: &[String],
        username: Option<&str>,
        username_pinned: bool,
        created_by: UserId,
        expires_at: DateTime<Utc>,
    ) -> RepositoryResult<Invitation> {
        let invitation = Invitation {
            id,
            groups: normalize_groups(groups),
            username: username.map(str::to_string),
            username_pinned,
            created_by,
            created_at: Utc::now(),
            expires_at,
            used_at: None,
            used_by: None,
            revoked_at: None,
            archived_at: None,
        };
        self.invitations.lock().await.push(StoredInvitation {
            code_hash: code_hash.to_string(),
            invitation: invitation.clone(),
        });
        Ok(invitation)
    }

    async fn list_invitations(&self) -> RepositoryResult<Vec<Invitation>> {
        let mut invitations = self
            .invitations
            .lock()
            .await
            .iter()
            .filter(|stored| stored.invitation.archived_at.is_none())
            .map(|stored| stored.invitation.clone())
            .collect::<Vec<_>>();
        invitations.sort_by_key(|invitation| std::cmp::Reverse(invitation.created_at));
        Ok(invitations)
    }

    async fn find_invitation_by_code(
        &self,
        code_hash: &str,
    ) -> RepositoryResult<Option<Invitation>> {
        Ok(self
            .invitations
            .lock()
            .await
            .iter()
            .find(|stored| stored.code_hash == code_hash)
            .map(|stored| stored.invitation.clone()))
    }

    async fn consume_invitation(
        &self,
        code_hash: &str,
        user_id: UserId,
    ) -> RepositoryResult<Option<Invitation>> {
        let now = Utc::now();
        let mut invitations = self.invitations.lock().await;
        let Some(stored) = invitations
            .iter_mut()
            .find(|stored| stored.code_hash == code_hash)
        else {
            return Ok(None);
        };
        if !stored.invitation.is_active(now) {
            return Ok(None);
        }
        stored.invitation.used_at = Some(now);
        stored.invitation.used_by = Some(user_id);
        Ok(Some(stored.invitation.clone()))
    }

    async fn revoke_invitation(&self, id: InvitationId) -> RepositoryResult<bool> {
        let now = Utc::now();
        let mut invitations = self.invitations.lock().await;
        let Some(stored) = invitations
            .iter_mut()
            .find(|stored| stored.invitation.id == id)
        else {
            return Ok(false);
        };
        if !stored.invitation.is_active(now) {
            return Ok(false);
        }
        stored.invitation.revoked_at = Some(now);
        Ok(true)
    }

    async fn archive_invitation(&self, id: InvitationId) -> RepositoryResult<bool> {
        let mut invitations = self.invitations.lock().await;
        let Some(stored) = invitations
            .iter_mut()
            .find(|stored| stored.invitation.id == id)
        else {
            return Ok(false);
        };
        if stored.invitation.archived_at.is_some() {
            return Ok(false);
        }
        stored.invitation.archived_at = Some(Utc::now());
        Ok(true)
    }
}

pub(super) struct MemorySession {
    user_id: UserId,
    password_hash: String,
    expires_at: DateTime<Utc>,
}

#[derive(Default)]
pub struct InMemorySessionRepository {
    pub(super) sessions: Mutex<HashMap<String, MemorySession>>,
    users: Option<Arc<InMemoryUserRepository>>,
}

impl InMemorySessionRepository {
    pub fn with_users(users: Arc<InMemoryUserRepository>) -> Self {
        Self {
            sessions: Mutex::default(),
            users: Some(users),
        }
    }

    pub async fn set_session_expiry(&self, token_hash: &str, expires_at: DateTime<Utc>) -> bool {
        match self.sessions.lock().await.get_mut(token_hash) {
            Some(session) => {
                session.expires_at = expires_at;
                true
            }
            None => false,
        }
    }

    fn users(&self) -> RepositoryResult<&InMemoryUserRepository> {
        self.users.as_deref().ok_or_else(|| {
            rejected("InMemorySessionRepository needs `with_users` to resolve a session's user")
        })
    }
}

#[async_trait::async_trait]
impl SessionRepository for InMemorySessionRepository {
    async fn create_session(
        &self,
        token_hash: &str,
        user_id: UserId,
        password_hash: &str,
    ) -> RepositoryResult<()> {
        let mut sessions = self.sessions.lock().await;
        if sessions.contains_key(token_hash) {
            return Err(rejected("Failed to create session"));
        }
        sessions.insert(
            token_hash.to_string(),
            MemorySession {
                user_id,
                password_hash: password_hash.to_string(),
                expires_at: Utc::now() + chrono::Duration::days(30),
            },
        );
        Ok(())
    }

    async fn get_session_user(&self, token_hash: &str) -> RepositoryResult<Option<User>> {
        let sessions = self.sessions.lock().await;
        let now = Utc::now();
        let Some(session) = sessions
            .get(token_hash)
            .filter(|session| session.expires_at > now)
        else {
            return Ok(None);
        };
        Ok(self
            .users()?
            .get_user_by_id(session.user_id)
            .await?
            .filter(|user| user.password_hash == session.password_hash))
    }

    async fn change_password(
        &self,
        user_id: UserId,
        password_hash: &str,
        keep_session: Option<&str>,
    ) -> RepositoryResult<bool> {
        let mut sessions = self.sessions.lock().await;
        let users = self.users()?;
        let Some(user) = users.get_user_by_id(user_id).await? else {
            return Ok(false);
        };
        users.set_password_hash(user.id, password_hash);
        sessions.retain(|token_hash, session| {
            session.user_id != user_id || Some(token_hash.as_str()) == keep_session
        });
        if let Some(session) = keep_session
            .and_then(|token_hash| sessions.get_mut(token_hash))
            .filter(|session| session.user_id == user_id)
        {
            session.password_hash = password_hash.to_string();
        }
        Ok(true)
    }

    async fn delete_session(&self, token_hash: &str) -> RepositoryResult<bool> {
        Ok(self.sessions.lock().await.remove(token_hash).is_some())
    }

    async fn delete_user_sessions(&self, user_id: UserId) -> RepositoryResult<u64> {
        let mut sessions = self.sessions.lock().await;
        let before = sessions.len();
        sessions.retain(|_, session| session.user_id != user_id);
        Ok((before - sessions.len()) as u64)
    }

    async fn purge_expired_sessions(&self) -> RepositoryResult<u64> {
        let now = Utc::now();
        let mut sessions = self.sessions.lock().await;
        let before = sessions.len();
        sessions.retain(|_, session| session.expires_at > now);
        if let Some(users) = &self.users {
            let mut hashes = HashMap::new();
            for user_id in sessions.values().map(|session| session.user_id) {
                if hashes.contains_key(&user_id) {
                    continue;
                }
                if let Some(user) = users.get_user_by_id(user_id).await? {
                    hashes.insert(user_id, user.password_hash);
                }
            }
            sessions.retain(|_, session| {
                hashes
                    .get(&session.user_id)
                    .is_none_or(|hash| *hash == session.password_hash)
            });
        }
        Ok((before - sessions.len()) as u64)
    }
}
