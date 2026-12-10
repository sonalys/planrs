use serde_json::Value;

use crate::{
    engine::Engine,
    error::{Error, Result},
    types::{
        AccessibleObjectRow, AccessibleSubjectRow, BulkCheckRow, Object, RelationshipTuple, Subject,
    },
};

/// SQL-shaped authorization entry points.
///
/// These methods use the same names, parameter order, and return shapes as the
/// authorization SQL functions applications usually call. They are plain Rust
/// because the offline database in the browser cannot install PL/pgSQL
/// functions, but the translation from a SQL call site is mechanical:
///
/// ```text
/// check_permission('user', '123', 'viewer', 'document', '456')
///   -> api.check_permission("user", "123", "viewer", "document", "456")
/// ```
///
/// Unknown object types and relations are not errors: checks return `0` and
/// list functions return no rows, matching the SQL contract.
pub struct SqlApi<'a> {
    engine: &'a Engine,
}

impl Engine {
    pub fn sql(&self) -> SqlApi<'_> {
        SqlApi { engine: self }
    }
}

/// Translate a SQL `p_after` bare subject id into the engine's canonical
/// subject form for a single filter (`user` or `group#member`).
fn sql_subject_cursor(filter: &str, after: Option<&str>) -> Option<String> {
    let after = after.filter(|value| !value.is_empty())?;
    match filter.split_once('#') {
        Some((type_name, relation)) => Some(format!("{type_name}:{after}#{relation}")),
        None => Some(format!("{filter}:{after}")),
    }
}

/// Convert a SQL `p_limit` to an engine page limit. `None` is unlimited;
/// `Some(n)` with `n <= 0` returns an empty page rather than unlimited rows.
fn sql_limit(limit: Option<i32>) -> Option<usize> {
    limit.map(|limit| usize::try_from(limit).unwrap_or(0))
}

/// SQL list results expose the subject id, not the typed canonical form; the
/// caller already supplied the subject type.
fn sql_subject_row(row: AccessibleSubjectRow) -> AccessibleSubjectRow {
    let subject_id = Subject::parse(&row.subject_id)
        .map(|subject| subject.object.id)
        .unwrap_or(row.subject_id);
    let next_cursor = row.next_cursor.map(|cursor| {
        Subject::parse(&cursor)
            .map(|subject| subject.object.id)
            .unwrap_or(cursor)
    });
    AccessibleSubjectRow {
        subject_id,
        next_cursor,
    }
}

impl SqlApi<'_> {
    /// `check_permission`: `1` allowed, `0` denied.
    pub fn check_permission(
        &self,
        subject_type: &str,
        subject_id: &str,
        relation: &str,
        object_type: &str,
        object_id: &str,
    ) -> Result<i32> {
        let subject = Subject::new(subject_type, subject_id);
        let object = Object::new(object_type, object_id);
        Ok(i32::from(self.engine.check(&subject, relation, &object)?))
    }

    /// `check_permission` with contextual tuples.
    pub fn check_permission_with_tuples(
        &self,
        subject_type: &str,
        subject_id: &str,
        relation: &str,
        object_type: &str,
        object_id: &str,
        contextual: &[RelationshipTuple],
    ) -> Result<i32> {
        let subject = Subject::new(subject_type, subject_id);
        let object = Object::new(object_type, object_id);
        Ok(i32::from(self.engine.check_with_tuples(
            &subject, relation, &object, contextual,
        )?))
    }

    /// `check_permission_bulk`: every position across the five arrays forms
    /// one check request. All arrays must have the same length.
    pub fn check_permission_bulk(
        &self,
        subject_types: &[&str],
        subject_ids: &[&str],
        relations: &[&str],
        object_types: &[&str],
        object_ids: &[&str],
    ) -> Result<Vec<BulkCheckRow>> {
        let length = subject_types.len();
        if [subject_ids, relations, object_types, object_ids]
            .iter()
            .any(|array| array.len() != length)
        {
            return Err(Error::invalid_input(
                "check_permission_bulk arrays must all have the same length",
            ));
        }
        let mut rows = Vec::with_capacity(length);
        for index in 0..length {
            let allowed = self.check_permission(
                subject_types[index],
                subject_ids[index],
                relations[index],
                object_types[index],
                object_ids[index],
            )?;
            rows.push(BulkCheckRow {
                idx: i32::try_from(index + 1).unwrap_or(i32::MAX),
                allowed,
            });
        }
        Ok(rows)
    }

    /// `list_accessible_objects`: sorted object ids with cursor pagination.
    pub fn list_accessible_objects(
        &self,
        subject_type: &str,
        subject_id: &str,
        relation: &str,
        object_type: &str,
        limit: Option<i32>,
        after: Option<&str>,
    ) -> Result<Vec<AccessibleObjectRow>> {
        let subject = Subject::new(subject_type, subject_id);
        self.engine
            .list_objects_page(&subject, relation, object_type, sql_limit(limit), after)
    }

    /// `list_accessible_objects` with contextual tuples.
    #[allow(clippy::too_many_arguments)]
    pub fn list_accessible_objects_with_tuples(
        &self,
        subject_type: &str,
        subject_id: &str,
        relation: &str,
        object_type: &str,
        limit: Option<i32>,
        after: Option<&str>,
        contextual: &[RelationshipTuple],
    ) -> Result<Vec<AccessibleObjectRow>> {
        let subject = Subject::new(subject_type, subject_id);
        self.engine.list_objects_page_with_tuples(
            &subject,
            relation,
            object_type,
            sql_limit(limit),
            after,
            contextual,
        )
    }

    /// `list_accessible_subjects`: subjects ordered wildcard-first, then
    /// alphabetically, with cursor pagination.
    ///
    /// `subject_type` may be `user` for concrete subjects or `group#member`
    /// for a userset filter.
    pub fn list_accessible_subjects(
        &self,
        object_type: &str,
        object_id: &str,
        relation: &str,
        subject_type: &str,
        limit: Option<i32>,
        after: Option<&str>,
    ) -> Result<Vec<AccessibleSubjectRow>> {
        let object = Object::new(object_type, object_id);
        let filters = [subject_type.to_string()];
        let after = sql_subject_cursor(subject_type, after);
        let rows = self.engine.list_subjects_page(
            &object,
            relation,
            &filters,
            sql_limit(limit),
            after.as_deref(),
        )?;
        Ok(rows.into_iter().map(sql_subject_row).collect())
    }

    /// `list_accessible_subjects` with several filters and contextual tuples.
    ///
    /// When a single filter is provided, `subject_id` and `after` /
    /// `next_cursor` use bare subject IDs (matching `list_accessible_subjects`).
    /// When multiple filters (or an empty filter list) are provided, canonical
    /// typed references (`type:id` / `type:id#relation`) are preserved to avoid
    /// cross-type or cross-userset ID collisions during pagination.
    #[allow(clippy::too_many_arguments)]
    pub fn list_accessible_subjects_with_tuples(
        &self,
        object_type: &str,
        object_id: &str,
        relation: &str,
        filters: &[String],
        limit: Option<i32>,
        after: Option<&str>,
        contextual: &[RelationshipTuple],
    ) -> Result<Vec<AccessibleSubjectRow>> {
        let object = Object::new(object_type, object_id);
        let single_filter = filters.len() == 1;
        let after = if single_filter {
            sql_subject_cursor(&filters[0], after)
        } else {
            after.map(str::to_string)
        };
        let rows = self.engine.list_subjects_page_with_tuples(
            &object,
            relation,
            filters,
            sql_limit(limit),
            after.as_deref(),
            contextual,
        )?;
        if single_filter {
            Ok(rows.into_iter().map(sql_subject_row).collect())
        } else {
            Ok(rows)
        }
    }

    /// `accessible_objects`: the full accessible set, sorted and deduplicated.
    pub fn accessible_objects(
        &self,
        subject_type: &str,
        subject_id: &str,
        relation: &str,
        object_type: &str,
    ) -> Result<Vec<String>> {
        let subject = Subject::new(subject_type, subject_id);
        self.engine.list_objects(&subject, relation, object_type)
    }

    /// `explain_permission`: a JSON resolution trace.
    pub fn explain_permission(
        &self,
        subject_type: &str,
        subject_id: &str,
        relation: &str,
        object_type: &str,
        object_id: &str,
        max_nodes: Option<i32>,
    ) -> Result<Value> {
        let subject = Subject::new(subject_type, subject_id);
        let object = Object::new(object_type, object_id);
        Ok(self
            .engine
            .explain(
                &subject,
                relation,
                &object,
                max_nodes.and_then(|max| usize::try_from(max).ok()),
            )?
            .to_json())
    }

    /// `expand_permission`: a JSON userset tree.
    pub fn expand_permission(
        &self,
        object_type: &str,
        object_id: &str,
        relation: &str,
        subject_type: Option<&str>,
        max_leaf: Option<i32>,
    ) -> Result<Value> {
        let object = Object::new(object_type, object_id);
        self.engine.expand(
            &object,
            relation,
            subject_type,
            max_leaf.and_then(|max| usize::try_from(max).ok()),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{MemoryStore, Model};

    fn engine() -> Engine {
        let model = Model::parse(
            r"
model
  schema 1.1
type user
type group
  relations
    define member: [user]
type document
  relations
    define viewer: [user, user:*, group#member]
    define editor: [user]
    define can_read: viewer but not blocked
    define blocked: [user]
",
        )
        .unwrap();
        let mut store = MemoryStore::new();
        store.add("user:alice", "viewer", "document:one").unwrap();
        store.add("user:bob", "editor", "document:one").unwrap();
        store
            .add("group:eng#member", "viewer", "document:two")
            .unwrap();
        store.add("user:carol", "member", "group:eng").unwrap();
        store.add("user:*", "viewer", "document:public").unwrap();
        Engine::from_memory(model, store).unwrap()
    }

    #[test]
    fn check_permission_returns_integers() {
        let engine = engine();
        let api = engine.sql();
        assert_eq!(
            api.check_permission("user", "alice", "can_read", "document", "one")
                .unwrap(),
            1
        );
        assert_eq!(
            api.check_permission("user", "bob", "can_read", "document", "one")
                .unwrap(),
            0
        );
        assert_eq!(
            api.check_permission("user", "carol", "viewer", "document", "two")
                .unwrap(),
            1
        );
        assert_eq!(
            api.check_permission("user", "nobody", "viewer", "document", "missing")
                .unwrap(),
            0
        );
    }

    #[test]
    fn bulk_checks_preserve_indexes() {
        let engine = engine();
        let rows = engine
            .sql()
            .check_permission_bulk(
                &["user", "user"],
                &["alice", "bob"],
                &["viewer", "viewer"],
                &["document", "document"],
                &["one", "one"],
            )
            .unwrap();
        assert_eq!(rows[0], BulkCheckRow { idx: 1, allowed: 1 });
        assert_eq!(rows[1], BulkCheckRow { idx: 2, allowed: 0 });
    }

    #[test]
    fn unknown_types_and_relations_follow_the_sql_contract() {
        // Requirement: unknown types and relations are not errors. Checks
        // return 0 and list calls return no rows, matching the SQL contract.
        let engine = engine();
        let api = engine.sql();
        assert_eq!(
            api.check_permission("widget", "alice", "viewer", "document", "one")
                .unwrap(),
            0
        );
        assert_eq!(
            api.check_permission("user", "alice", "unknown_relation", "document", "one")
                .unwrap(),
            0
        );
        assert!(
            api.list_accessible_objects(
                "user",
                "alice",
                "unknown_relation",
                "document",
                None,
                None
            )
            .unwrap()
            .is_empty()
        );
        assert!(
            api.list_accessible_subjects("document", "one", "unknown_relation", "user", None, None)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn list_and_pagination_match_sql_contract() {
        let engine = engine();
        let api = engine.sql();
        let page = api
            .list_accessible_objects("user", "alice", "viewer", "document", Some(1), None)
            .unwrap();
        assert_eq!(page.len(), 1);
        assert_eq!(page[0].object_id, "one");
        assert_eq!(page[0].next_cursor.as_deref(), Some("one"));

        let page = api
            .list_accessible_objects("user", "alice", "viewer", "document", Some(1), Some("one"))
            .unwrap();
        assert_eq!(page[0].object_id, "public");
        assert_eq!(page[0].next_cursor, None);

        let ids = api
            .accessible_objects("user", "carol", "viewer", "document")
            .unwrap();
        assert_eq!(ids, vec!["public", "two"]);
    }

    #[test]
    fn list_subjects_returns_concrete_members_and_wildcards() {
        let engine = engine();
        let api = engine.sql();
        let subjects = api
            .list_accessible_subjects("document", "public", "viewer", "user", None, None)
            .unwrap();
        assert_eq!(subjects.len(), 1);
        assert_eq!(subjects[0].subject_id, "*");
    }

    #[test]
    fn list_subjects_accepts_userset_filters_and_ids() {
        let engine = engine();
        let rows = engine
            .sql()
            .list_accessible_subjects("document", "two", "viewer", "group#member", None, None)
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].subject_id, "eng");
        assert_eq!(rows[0].next_cursor, None);
    }

    #[test]
    fn explain_and_expand_are_valid_json() {
        let engine = engine();
        let api = engine.sql();
        let trace = api
            .explain_permission("user", "alice", "viewer", "document", "one", None)
            .unwrap();
        assert_eq!(trace["result"], true);
        let tree = api
            .expand_permission("document", "one", "viewer", Some("user"), None)
            .unwrap();
        assert!(tree.get("root").is_some());
    }
}
